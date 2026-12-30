//! One ACP (Agent Client Protocol) client for every harness that speaks it, on the official
//! `agent-client-protocol` crate. What differs per agent is an [`AcpFlavor`]: Grok Build
//! (`grok.rs`) and legacy Cursor chats (`cursor/acp.rs`) are flavors.
//!
//! The core owns the session's life: spawn and `initialize`, `session/new` or `session/load` (its
//! replay is history, hidden until the first prompt), the first mode and model, prompts and how they
//! settle (answer, the agent's own completion notice, a Stop the agent ignores, steering by the next
//! prompt), permission requests (Koko's own answers, cards and the Accept edits path check), the
//! agent's extension requests as cards, session updates as driver events, and startup failures.
//!
//! - `ingress`: the bounded queue producers admit events into synchronously, so a stalled
//!   consumer never stalls protocol reads; terminal events have reserved capacity.
//! - `startup`: the steps a start can fail at, stderr, and handing the failure to `spawn`'s caller.
//! - `turn`: commands to the worker, how a prompt settles, the replay wait.
//! - `permission`: Koko's own answers, the Accept edits path check, option picking.
//! - `content`: prompt blocks and the guide, Koko's MCP server, generic tool and command names.
//!
//! A new flavor implements `command` (binary, arguments per permission mode, environment such as an
//! account's data folder) and its startup errors, and overrides only what differs from plain ACP. An
//! agent that asks before acting in its `default` mode gets Koko's own answers from `auto_permission`
//! (the Accept edits path check included) with `session_mode` and `POLICY_FOLLOWS_MODE`; one that steers
//! by the next prompt says so in `steers_with_prompt`; `EFFORT_OPTION` names its thinking option, and
//! `session_meta` carries what `session/new` and `session/load` need (an appended system prompt).

mod code_span;
#[cfg(all(test, unix))]
mod compact_tests;
mod content;
pub(crate) mod diff;
mod elicitation;
#[cfg(all(test, unix))]
mod idle_tests;
mod ingress;
#[cfg(all(test, unix))]
mod mcp_skip_tests;
mod nested;
pub(crate) mod permission;
mod startup;
mod turn;
mod unrecognized;
#[cfg(all(test, unix))]
mod unrecognized_tests;
#[cfg(all(test, unix))]
mod watchdog_tests;
pub(crate) mod wire;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::schema::v1::{
    AuthenticateRequest, CancelNotification, ClientCapabilities, ContentBlock, Implementation, InitializeRequest, InitializeResponse,
    LoadSessionRequest, McpServer, Meta, NewSessionRequest, PermissionOption, PromptRequest, RequestPermissionRequest,
    RequestPermissionResponse, SessionConfigOption, SessionConfigValueId, SessionId, SessionModeState, SessionNotification, SessionUpdate,
    SetSessionConfigOptionRequest, SetSessionModeRequest, ToolCall as AcpToolCall, ToolCallStatus, ToolCallUpdateFields, ToolKind,
};
use agent_client_protocol::{
    Agent, ByteStreams, Client, ConnectionTo, Handled, Responder, UntypedMessage, on_receive_notification, on_receive_request,
};
use async_trait::async_trait;
use koko_protocol::*;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use crate::binary::resolve;
use crate::{AgentSession, DriverError, DriverEvent, NativeToolBridge, Result, SessionConfig, SpawnedSession};

pub(crate) use content::{blocks_with_guide, command_update, mcp_servers, merge_text_blocks, option_list, prompt_blocks, tool_name};
pub(crate) use permission::{Ask, PlanExitAsk, auto_response, cancelled, card_summary, permission_response, selected};
pub(crate) use startup::{Startup, fail_startup, rejects_arguments, remember_stderr, stderr_text};
pub(crate) use turn::{Completion, LOAD_REPLAY_IDLE, LOAD_STALL, LOAD_TIMEOUT, SessionCommand};
#[cfg(test)]
pub(crate) use {
    content::prompt_with_guide,
    startup::STDERR_TAIL_BYTES,
    turn::{CANCEL_GRACE, LoadOutcome, Settled, await_session_load, settle_prompt},
};
// Only the fake-agent session tests, which run on Unix, use these.
#[cfg(all(test, unix))]
pub(crate) use turn::{TEST_CANCEL_GRACE_MS, TEST_REPLAY_IDLE_MS};

/// ACP's "authentication required" error code.
const AUTH_REQUIRED: i32 = -32000;

/// A silence budget as a person reads it ("15 minutes", "90 seconds", "1 second").
pub(crate) fn idle_words(limit: Duration) -> String {
    let secs = limit.as_secs();
    if secs >= 120 && secs.is_multiple_of(60) {
        format!("{} minutes", secs / 60)
    } else if secs == 60 {
        "1 minute".into()
    } else if secs == 1 {
        "1 second".into()
    } else {
        format!("{secs} seconds")
    }
}

/// A startup step that never answered, as its failure detail reads.
fn stall_detail(step: &str, limit: Option<Duration>) -> String {
    match limit {
        Some(limit) => format!("{step}: no answer in {}", idle_words(limit)),
        None => format!("{step}: no answer"),
    }
}

/// Whether an update is real progress (assistant output, a plan, tool activity) rather than
/// housekeeping (mode, command list, usage counters, session info, a replayed user chunk).
/// Only progress moves the no-progress watchdog: an agent alive on the wire but wedged, sending
/// nothing but housekeeping, still fails at the budget.
fn is_progress(update: &SessionUpdate) -> bool {
    matches!(
        update,
        SessionUpdate::AgentMessageChunk(_)
            | SessionUpdate::AgentThoughtChunk(_)
            | SessionUpdate::ToolCall(_)
            | SessionUpdate::ToolCallUpdate(_)
            | SessionUpdate::Plan(_)
    )
}

/// Whether an update is a resumed conversation replaying: turn progress, plus the replayed
/// user chunks. Housekeeping (mode, commands, usage, config, session info) is the agent's
/// state, not its history, so it neither delays a quiet replay nor keeps a wedged load alive.
fn is_replay_activity(update: &SessionUpdate) -> bool {
    is_progress(update) || matches!(update, SessionUpdate::UserMessageChunk(_))
}

/// A tool call as Koko names it: the name, and the arguments when the call is really an MCP tool's.
pub(crate) struct ToolIdentity {
    pub(crate) name: String,
    /// Set when the agent ran an MCP tool through a built-in of its own: the MCP tool's own arguments.
    pub(crate) mcp_arguments: Option<Value>,
}

/// A permission card's contents. The core adds the request and tool call ids.
pub(crate) struct PermissionCard {
    pub(crate) tool_name: String,
    pub(crate) input: Value,
    pub(crate) summary: String,
}

/// The config option writes that select a model and effort, in order, and the model to report as in use.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ConfigSelection {
    pub(crate) writes: Vec<(String, String)>,
    /// The model reported in `SessionBound` (`None`: the agent's default).
    pub(crate) model: Option<String>,
}

/// An extension request (`x.ai/…`, `cursor/…`) the flavor handles.
pub(crate) enum Extension {
    /// Shown to the user as a card; the agent gets the answer.
    Ask(Box<dyn ExtensionAsk>),
    /// Answered at once, with no card (a request Koko declines outright).
    Reply(Value),
}

/// An extension request shown to the user. Questions and plans reach the user whatever the permission mode.
pub(crate) trait ExtensionAsk: Send + Sync + 'static {
    fn kind(&self) -> Ask;
    /// The card Koko shows.
    fn card(&self, request_id: String) -> DriverEvent;
    /// The agent's response to the user's decision (`None`: the turn ended unanswered).
    fn response(&self, decision: Option<ApprovalDecision>) -> Value;
}

impl ExtensionAsk for PlanExitAsk {
    fn kind(&self) -> Ask {
        Ask::Question
    }
    fn card(&self, request_id: String) -> DriverEvent {
        PlanExitAsk::card(self, request_id)
    }
    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        PlanExitAsk::response(self, decision)
    }
}

/// What differs between ACP agents. Everything but the process, its startup errors and the name has
/// a default that fits a plain ACP agent.
pub(crate) trait AcpFlavor: Send + Sync + Sized + 'static {
    /// The agent's own "this prompt is done" notice ([`std::convert::Infallible`] when it sends none).
    type Completion: Completion;

    const KIND: ProviderKind;
    /// The error text once the session's worker is gone.
    const CLOSED: &'static str = "session closed";
    /// `interrupt` on a closed session is an error, not a no-op.
    const INTERRUPT_REPORTS_CLOSED: bool = false;
    /// How long `close` waits for the session to end before it stops it; `None` returns at once.
    const CLOSE_WAIT: Option<Duration> = None;
    /// The agent has no system channel: Koko's guide rides on the first ordinary prompt.
    const CARRIES_GUIDE: bool = false;
    /// Show images the agent writes in its messages.
    const AGENT_IMAGES: bool = false;
    /// Koko's own permission answers follow a live mode switch (else they keep the mode the session started in).
    const POLICY_FOLLOWS_MODE: bool = false;
    /// A steer the agent can't take goes back to the daemon as a follow-up (`SteerFallback`), not refused.
    const STEER_FALLBACK: bool = false;
    /// Quiet after a `session/load` replay chunk that counts the load as done, for an agent that can leave
    /// the load unanswered; `None` waits for the answer, however long, and hides the whole replay until then.
    const REPLAY_IDLE: Option<Duration>;
    /// The longest wait for `session/load`; `None` waits as long as the agent takes.
    const LOAD_TIMEOUT: Option<Duration>;
    /// How long `session/load` may make no replay progress before the start fails as wedged.
    /// A flavor with no total load bound names one here, so an agent that stays alive but
    /// silent through a resume cannot hold the thread forever, while a replay that keeps
    /// making progress is never cut off. Housekeeping updates are not replay progress.
    const LOAD_STALL: Option<Duration> = None;
    /// The prompt that compacts the conversation, when the agent has one.
    const COMPACT: Option<&'static str> = None;
    /// Why the permission mode can't change during a session, when [`AcpFlavor::session_mode`] has no mode for it.
    const NO_MODE_SWITCH: &'static str = "This harness can't change its permission mode during a session";
    /// Why the model can't change during a session (else `session/set_config_option` "model" switches it).
    const NO_MODEL_SWITCH: Option<&'static str> = None;
    /// The config option that sets the reasoning effort (also at session start), and why there is none.
    const EFFORT_OPTION: Option<&'static str> = None;
    const NO_EFFORT_SWITCH: &'static str = "This harness does not expose effort switching over ACP";
    /// A model that couldn't be set is still reported as the one in use, without a notice.
    const KEEPS_UNSET_MODEL: bool = false;
    /// In front of the text a dropped connection ends the session with.
    const ERROR_PREFIX: &'static str = "";

    /// Rewrite each message the agent sends before the client reads it: an agent's own fields that ACP's
    /// types would drop can move into `_meta` there. Only called when `REWRITES_INCOMING`.
    const REWRITES_INCOMING: bool = false;
    /// `session/set_config_option` for the model and effort waits for the next prompt (what is picked
    /// during a turn applies to the next one, as a harness that starts a process per turn does).
    const CONFIG_AT_NEXT_PROMPT: bool = false;
    /// The agent goes on after its prompt answers: a command it backgrounded holds the turn open until
    /// the agent's reply to it closes, and a reply it starts with no prompt open is a turn of its own
    /// (`ResponseStarted`), ended the same way. Every reply of such an agent ends with `usage_update`.
    const BACKGROUND_REPLIES: bool = false;
    /// On V1, keep consecutive named chunks in one message run unless a tool call intervened
    /// (for agents such as `agy acp` that assign a new `messageId` per internal step without
    /// `whole` messages). Other flavors keep each agent `messageId` as its own block.
    const MERGE_CONSECUTIVE_V1_MESSAGES: bool = false;
    /// Fail a prompt whose agent makes no real progress, runs no tool and asks nothing for this
    /// long: a wedged-but-alive agent must not hold its turn (and the messages queued behind
    /// it) forever. Every flavor gets the watchdog by default; a flavor whose agent
    /// legitimately stays silent longer names its own budget. The user's `acp_idle_limit`
    /// setting can replace it with a fixed bound or turn it off for new turns, and
    /// a readable `KOKO_TURN_IDLE_TIMEOUT_SECS` pins the bound over both.
    const INACTIVITY_LIMIT: Option<Duration> = Some(turn::DEFAULT_INACTIVITY);
    /// How long one startup step (`initialize`, `session/new`, the first mode/model) may
    /// go unanswered before the start fails instead of holding the thread forever: the
    /// spawn-stall shape of a silent agent. Every flavor gets the bound by default; a
    /// flavor whose agent legitimately starts slower names its own. `authenticate` is
    /// never bounded by it, because signing in waits on the person, and `session/load`
    /// keeps its own `LOAD_TIMEOUT` rule.
    const STARTUP_TIMEOUT: Option<Duration> = Some(turn::STARTUP_TIMEOUT);
    /// End the session as soon as the agent's process is gone (its stderr closed), so the daemon starts
    /// a new one for the next message instead of sending it to a dead connection.
    const ENDS_WITH_PROCESS: bool = false;
    /// The agent's subagents send their own updates on this connection, under their own session ids: they
    /// belong to the subagent ([`AcpFlavor::child_task`]), never to the reply. Off, every update is the reply's.
    const CHILD_SESSIONS: bool = false;
    /// Subagents in nested sessions (updates under a session id that is not
    /// the root's) get a runtime task and child thread from the core, keyed
    /// on that structure alone. Off for a flavor that reports its subagents
    /// itself some other way, so they are never reported twice.
    const NESTED_SESSIONS: bool = true;
    /// Show the agent's plan updates as calls of a plan tool, which every client draws as one checklist.
    const PLAN_AS_TOOL: bool = false;
    /// The agent takes a message into its running turn through a method of its own
    /// ([`AcpFlavor::interjection`]) and says later whether it was read (`SteerSettled`).
    const INTERJECTS: bool = false;

    /// The agent's process: binary, arguments for the permission mode, environment. The core adds the
    /// working folder, pipes, `kill_on_drop` and the process group.
    fn command(&self, bin: &Path, config: &SessionConfig) -> Command;
    /// The harness as people read it ("Grok Build", or an ACP agent's own name).
    fn name(&self) -> &str;
    /// The program to start: the configured binary, else [`AcpFlavor::KIND`]'s on `PATH`.
    fn binary(&self, config: &SessionConfig) -> Result<PathBuf> {
        resolve(Self::KIND, config.binary.as_ref())
    }
    /// The config option that sets the reasoning effort, given the session's options
    /// (`EFFORT_OPTION` unless the flavor reads it from the options).
    fn effort_option(&self, _options: &[SessionConfigOption]) -> Option<String> {
        Self::EFFORT_OPTION.map(str::to_owned)
    }
    /// `spawn`'s error for a start that failed at `step`; `detail` is the technical text, `stderr` what the agent printed.
    fn startup_error(&self, step: Startup, detail: &str, stderr: &str) -> DriverError;
    /// `spawn`'s error when the agent quit before the session was bound; its stderr tail says why.
    fn exited_during_startup(&self, stderr: &std::sync::Mutex<String>) -> DriverError;

    /// What the agent said at `initialize`, before its session is opened or configured.
    fn initialized(&self, _init: &InitializeResponse) {}
    /// `initialize`'s `_meta`.
    fn initialize_meta(&self) -> Option<Meta> {
        None
    }
    /// `initialize`'s client name and version.
    fn client_info(&self) -> Implementation {
        Implementation::new("koko", env!("CARGO_PKG_VERSION"))
    }
    /// See `REWRITES_INCOMING`. Returns a message to pass on just before this one (text the flavor held
    /// back and releases ahead of it).
    fn rewrite_incoming(&self, _message: &mut Value) -> Option<Value> {
        None
    }
    /// Koko's MCP servers for `session/new` and `session/load`.
    fn mcp_servers(&self, bridge: Option<&NativeToolBridge>) -> Result<Vec<McpServer>> {
        mcp_servers(self.name(), bridge)
    }
    /// The stdio server that stands in for Koko's HTTP one when the agent cannot use HTTP
    /// MCP servers (`None`: the tools are simply unavailable, and the session says so).
    fn mcp_stdio_fallback(&self, bridge: Option<&NativeToolBridge>) -> Option<McpServer> {
        bridge.and_then(content::stdio_mcp_server)
    }
    /// `_meta` that puts Koko's guide in the agent's system prompt, when this agent takes one. The guide
    /// then never rides on a prompt.
    fn system_prompt_meta(&self, _init: &InitializeResponse, _guide: &str) -> Option<Meta> {
        None
    }
    /// [`AcpFlavor::session_mode`], knowing the modes the session advertised.
    fn session_mode_in(&self, mode: PermissionMode, _modes: Option<&SessionModeState>) -> Option<&'static str> {
        self.session_mode(mode)
    }
    /// The config writes for a model and effort, from the session's options; `None` sets option
    /// `model` and `EFFORT_OPTION` as given.
    fn config_selection(&self, _model: Option<&str>, _effort: Option<&str>, _options: &[SessionConfigOption]) -> Option<ConfigSelection> {
        None
    }
    /// A tool that goes on after its prompt answers (see `BACKGROUND_REPLIES`).
    fn tool_outlives_prompt(&self, _call: &AcpToolCall) -> bool {
        false
    }
    /// The turn's end for a prompt whose agent went silent for `silent_for`
    /// (see `INACTIVITY_LIMIT`): a typed, retryable problem that says how long
    /// the agent was silent. The prompt is cancelled first; the next message goes
    /// to the same session when the agent settles, and restarts it when it does not.
    fn silent_failure(&self, silent_for: Duration) -> DriverEvent {
        let silent = idle_words(silent_for);
        let problem =
            Problem::new(ProblemKind::Internal, format!("{} sent no turn progress for {silent} while a prompt was open", self.name()))
                .with_subject(Self::KIND.as_str())
                .with_copy(
                    format!("{} stopped responding", self.name()),
                    format!("No progress for {silent}. Send your message again to continue."),
                )
                .with_action(ProblemAction::retry("Try again"));
        DriverEvent::TurnFailed {
            error: format!("{} stopped responding after it made no progress for {silent}. Send your message again.", self.name()),
            problem: Some(problem),
            accounting: None,
        }
    }
    /// Where the agent's own record of the session stands before a prompt, for [`AcpFlavor::prompt_outcome`].
    fn prompt_mark(&self, _session_id: &str) -> Option<i64> {
        None
    }
    /// The turn's end, given what the agent recorded for this prompt since `mark` (an agent that reports
    /// a failure as text and `end_turn` records it there).
    fn prompt_outcome(&self, _session_id: &str, _mark: Option<i64>, event: DriverEvent) -> DriverEvent {
        event
    }
    /// Text the flavor held back from the prompt that just ended (see [`AcpFlavor::rewrite_incoming`]),
    /// shown at the end of its turn. Read right after [`AcpFlavor::prompt_outcome`].
    fn released_text(&self) -> Option<String> {
        None
    }
    /// A permission request that is really the agent's question to the user.
    fn permission_question(&self, _request: &RequestPermissionRequest) -> Option<Box<dyn ExtensionAsk>> {
        None
    }
    /// The auth method to `authenticate` with after `initialize`, when the agent offers it (its answer is not checked).
    fn auth_method(&self) -> Option<&str> {
        None
    }
    /// The auth method to `authenticate` with when `session/new` says the agent needs a sign-in
    /// (`-32000`), before trying once more. The agent signs in by itself (a page it opens reaches the
    /// user through the session's browser handoff).
    fn auth_on_required(&self, _init: &InitializeResponse) -> Option<String> {
        None
    }
    /// `session/new` and `session/load`'s `_meta` (an appended system prompt, say).
    fn session_meta(&self, _init: &InitializeResponse, _config: &SessionConfig) -> Option<Meta> {
        None
    }
    /// The ACP session mode a permission mode starts in (and switches to), if the agent takes one.
    fn session_mode(&self, _mode: PermissionMode) -> Option<&'static str> {
        None
    }
    /// The agent's native plan session mode, when the session advertises
    /// it: a Plan turn selects it, and leaving Plan restores the
    /// permission mode's session mode. `None` keeps Koko's own gate.
    fn native_plan_mode(&self, _modes: Option<&SessionModeState>) -> Option<&'static str> {
        None
    }
    /// The session mode that leaving the native plan mode goes back to.
    fn mode_after_plan(&self, mode: PermissionMode, modes: Option<&SessionModeState>) -> Option<&'static str> {
        self.session_mode_in(mode, modes)
    }
    /// The session is bound: what `initialize` and `session/new` (or `session/load`) reported (in V1's
    /// shape whichever `protocol` the agent speaks, 1 or 2), with the config options once the model and
    /// effort were applied.
    fn session_bound(
        &self,
        _init: &InitializeResponse,
        _protocol: u32,
        _modes: Option<&SessionModeState>,
        _options: &[SessionConfigOption],
    ) {
    }
    /// Whether this agent carries a running turn on when it gets the next prompt (else steering falls back).
    fn steers_with_prompt(&self, _init: &InitializeResponse) -> bool {
        false
    }

    /// A user message as the blocks the agent receives.
    fn blocks(&self, message: &UserMessage) -> Vec<ContentBlock> {
        prompt_blocks(message)
    }
    /// `session/prompt`'s `_meta` for a prompt Koko calls `prompt_id`.
    fn prompt_meta(&self, _prompt_id: &str) -> Option<Meta> {
        None
    }
    /// The agent's completion notice in an extension notification, if it is one.
    fn completion(&self, _method: &str, _params: &Value) -> Option<Self::Completion> {
        None
    }
    /// An extension notification this flavor recognizes as its own, even when
    /// it is not a completion notice (setup phases, MCP status, background
    /// tasks): recognized-but-ignored, so it is not captured as unrecognized
    /// diagnostics. Anything else unclaimed is captured.
    fn recognizes_notice(&self, _method: &str, _params: &Value) -> bool {
        false
    }
    /// What an extension notification reports besides a completion (a subagent, a settled steer).
    fn notice_events(&self, _method: &str, _params: &Value) -> Vec<DriverEvent> {
        Vec::new()
    }
    /// The subagent a child session belongs to: its task id, and the tool call that started it.
    fn child_task(&self, _session_id: &str) -> Option<(String, Option<String>)> {
        None
    }
    /// The request that puts `text` in the running turn (see `INTERJECTS`).
    fn interjection(&self, _session_id: &str, _id: &str, _text: &str) -> Option<UntypedMessage> {
        None
    }
    /// How full the context is, from the prompt answer's `_meta`.
    fn prompt_context(&self, _meta: Option<&Meta>) -> Option<ContextUsage> {
        None
    }
    /// A turn's tokens and cost from the prompt answer's `_meta`. Plain ACP: the standard
    /// per-prompt counters the wire kept under [`wire::PROMPT_USAGE`], for every agent. A flavor
    /// whose agent reports something else (a cost, cumulative counters) overrides this.
    fn turn_usage(&self, meta: Option<&Meta>) -> (Usage, Option<f64>) {
        (per_turn_usage(meta.and_then(|meta| meta.get(wire::PROMPT_USAGE))), None)
    }
    /// The turn's end for a failed `session/prompt`.
    fn prompt_failure(&self, error: &agent_client_protocol::Error) -> DriverEvent {
        DriverEvent::turn_failed(Self::KIND, error.to_string())
    }

    /// What a tool call is, from its kind, title, `_meta` and input.
    fn tool_identity(&self, kind: &ToolKind, title: &str, _meta: Option<&Meta>, _raw_input: Option<&Value>) -> ToolIdentity {
        ToolIdentity { name: tool_name(kind, title), mcp_arguments: None }
    }
    /// A tool call that only repeats what another update shows (the plan tool, see `PLAN_AS_TOOL`).
    fn hides_tool(&self, _meta: Option<&Meta>) -> bool {
        false
    }
    /// A started tool call's name and input.
    fn tool_call(&self, call: &AcpToolCall) -> (String, Value) {
        let identity = self.tool_identity(&call.kind, &call.title, call.meta.as_ref(), call.raw_input.as_ref());
        match identity.mcp_arguments {
            Some(arguments) => (identity.name, arguments),
            None => (identity.name, json!({ "title": call.title, "raw": call.raw_input })),
        }
    }
    /// A finished tool call's output and whether it failed. `status` is `completed` or `failed`.
    fn tool_output(&self, status: Option<&str>, fields: ToolCallUpdateFields) -> (Value, bool) {
        let content = serde_json::to_value(&fields.content).unwrap_or(Value::Null);
        (json!({ "status": status, "raw": fields.raw_output, "content": content, "title": fields.title }), status == Some("failed"))
    }
    /// A session update the core doesn't map (a plan, say).
    fn other_update(&self, _update: SessionUpdate) -> Option<DriverEvent> {
        None
    }

    /// The answer Koko sends without a card, if any.
    fn auto_permission(&self, mode: PermissionMode, request: &RequestPermissionRequest, cwd: &Path) -> Option<RequestPermissionResponse> {
        auto_response(mode, &request.tool_call.fields, cwd, &request.options, None)
    }
    /// The card for a permission request.
    fn permission_card(&self, request: &RequestPermissionRequest, cwd: &Path) -> PermissionCard {
        let fields = &request.tool_call.fields;
        let title = fields.title.clone().unwrap_or_default();
        let identity =
            self.tool_identity(&fields.kind.unwrap_or(ToolKind::Other), &title, request.tool_call.meta.as_ref(), fields.raw_input.as_ref());
        let raw = identity.mcp_arguments.or_else(|| fields.raw_input.clone());
        // The typed kind rides along: the tool name can be the agent's own
        // title or meta name, so the daemon's Plan gate classifies a
        // read-only request by this, never by the name's wording.
        let kind = fields.kind.and_then(|kind| serde_json::to_value(kind).ok());
        let input = json!({ "title": title, "raw": raw, "locations": fields.locations, "options": option_list(&request.options), "koko_tool_kind": kind });
        PermissionCard { tool_name: identity.name, input, summary: card_summary(fields, cwd) }
    }
    /// The response to the user's decision on a card (`None`: unanswered), and a notice to show with it.
    fn permission_answer(
        &self,
        options: &[PermissionOption],
        decision: Option<&ApprovalDecision>,
    ) -> (RequestPermissionResponse, Option<String>) {
        permission_response(self.name(), None, options, decision)
    }
    /// An extension request this flavor handles.
    fn extension_request(&self, _method: &str, _params: &Value) -> Option<Extension> {
        None
    }
}

/// Start a session of `flavor`.
pub(crate) async fn spawn<F: AcpFlavor>(flavor: F, config: SessionConfig) -> Result<SpawnedSession> {
    let bin = flavor.binary(&config)?;
    // Checked before the agent starts, so a refused bridge costs no process.
    let mcp_servers = flavor.mcp_servers(config.native_tool_bridge.as_ref())?;
    let mcp_fallback = flavor.mcp_stdio_fallback(config.native_tool_bridge.as_ref());
    // Producers admit into the bounded ingress queue synchronously; its forwarder is the only
    // task that waits on the consumer, through this small channel.
    let (events_tx, events_rx) = mpsc::channel(16);
    let ingress = ingress::Ingress::new(ingress::Limits::default());
    ingress.forward(events_tx);
    let (cmd_tx, cmd_rx) = mpsc::channel::<SessionCommand>(64);
    let (bound_tx, bound_rx) = oneshot::channel::<Result<Bound>>();

    // A new conversation carries Koko's guide (and a Coordinator's lead instructions) on its first
    // ordinary prompt. A resumed one that already holds it gets nothing; one that never received it gets it once.
    let guide = match (&config.resume_session_id, config.resume_lacks_instructions) {
        _ if !F::CARRIES_GUIDE => None,
        (None, _) | (Some(_), true) => config.native_tool_bridge.as_ref().and_then(|bridge| bridge.provider_instructions()),
        (Some(_), false) => None,
    };

    let flavor = Arc::new(flavor);
    let stderr_tail = Arc::new(std::sync::Mutex::new(String::new()));
    let (stderr_closed_tx, mut stderr_closed) = tokio::sync::watch::channel(false);
    let shared = Arc::new(Shared::new(ingress.clone(), config.permission_mode, config.cwd.clone()));
    *shared.lock_config() = Config { model: config.model.clone(), effort: config.effort.clone(), ..Config::default() };
    let (finished, closed) = tokio::sync::watch::channel(());
    let connection = Connection {
        flavor: flavor.clone(),
        bin,
        config,
        guide: guide.clone(),
        mcp_servers,
        mcp_fallback,
        shared: shared.clone(),
        stderr_tail: stderr_tail.clone(),
        stderr_closed: stderr_closed_tx,
    };
    let worker = crate::process_tree::SessionTask(tokio::spawn(async move {
        let _finished = finished;
        let outcome = connection.run(cmd_rx, bound_tx).await;
        let error = outcome.err().map(|e| e.to_string());
        ingress.emit(DriverEvent::Exited { code: None, error });
        let snapshot = ingress.snapshot();
        if snapshot.dropped > 0 || snapshot.evicted > 0 || snapshot.terminal_overflow > 0 {
            tracing::info!(
                queued = snapshot.queued,
                queued_bytes = snapshot.queued_bytes,
                dropped = snapshot.dropped,
                evicted = snapshot.evicted,
                coalesced = snapshot.coalesced,
                terminal_overflow = snapshot.terminal_overflow,
                peak_queued = snapshot.peak_queued,
                peak_bytes = snapshot.peak_bytes,
                "ACP session exited after event backlog overflow"
            );
        }
    }));

    let bound = match bound_rx.await {
        Ok(Ok(bound)) => bound,
        Ok(Err(e)) => return Err(e),
        Err(_) => {
            startup::stderr_settled(&mut stderr_closed).await;
            return Err(flavor.exited_during_startup(&stderr_tail));
        }
    };
    // A guide the agent's system prompt carries never rides on a prompt.
    let guide = if bound.guide_in_system_prompt { None } else { guide };
    let handle = Handle {
        flavor,
        commands: cmd_tx,
        guide: Mutex::new(guide),
        shared,
        steers: bound.steers,
        pending_steers: Default::default(),
        closed,
        worker,
    };
    Ok(SpawnedSession { session: Box::new(handle), events: events_rx })
}

/// A bound session, as the worker reports it to `spawn`.
struct Bound {
    /// The agent carries a running turn on with the next prompt.
    steers: bool,
    /// Koko's guide went into the agent's system prompt.
    guide_in_system_prompt: bool,
}

/// The session's config: what the agent offers, and the model and effort Koko wants.
#[derive(Debug, Default)]
struct Config {
    /// The modes `session/new` (or `session/load`) advertised.
    modes: Option<SessionModeState>,
    /// The agent's config options, as it last reported them.
    options: Vec<SessionConfigOption>,
    model: Option<String>,
    effort: Option<String>,
    /// The model and effort still to be applied before the next prompt (`CONFIG_AT_NEXT_PROMPT`).
    stale: bool,
}

struct Shared {
    events: ingress::Ingress,
    /// Open cards: Koko's request id -> what it asks and where the answer goes.
    pending: Mutex<HashMap<String, (Ask, oneshot::Sender<ApprovalDecision>)>>,
    /// The mode Koko's own permission answers follow.
    mode: std::sync::Mutex<PermissionMode>,
    /// Koko selected the agent's native plan mode for a Plan turn, so
    /// leaving Plan restores the permission mode. A native plan selected
    /// any other way is not Koko's to undo.
    native_plan_by_koko: std::sync::Mutex<bool>,
    /// The current turn is a Koko Plan turn, native plan mode or not: the
    /// daemon gate decides every permission request in it (a read asks
    /// once, a mutation is refused), so `auto_permission` must not answer
    /// first, whatever the permission mode.
    plan_turn: std::sync::Mutex<bool>,
    cwd: PathBuf,
    config: std::sync::Mutex<Config>,
    activity: std::sync::Mutex<turn::Activity>,
    /// Rings when the agent starts a reply by itself.
    woke: tokio::sync::Notify,
    /// The user's idle-progress bound for turns sent from now on.
    idle_limit: std::sync::Mutex<AcpIdleLimit>,
    /// The agent's process while it runs (0: not started, or gone).
    pid: std::sync::atomic::AtomicU32,
    /// The agent's latest advertised commands include `compact`, so the compact
    /// action can send it even when the flavor names no fixed command.
    compact_advertised: std::sync::atomic::AtomicBool,
    /// Steers the agent has settled, for a session torn down before its events are read (`INTERJECTS`).
    settled_steers: std::sync::Mutex<std::collections::VecDeque<(String, crate::SteerOutcome)>>,
}

/// How many settled steers a session remembers.
const SETTLED_STEERS_KEPT: usize = 32;

impl Shared {
    fn new(events: ingress::Ingress, mode: PermissionMode, cwd: PathBuf) -> Self {
        Self {
            events,
            pending: Mutex::new(HashMap::new()),
            mode: std::sync::Mutex::new(mode),
            native_plan_by_koko: std::sync::Mutex::new(false),
            plan_turn: std::sync::Mutex::new(false),
            cwd,
            config: std::sync::Mutex::new(Config::default()),
            activity: std::sync::Mutex::new(turn::Activity::new()),
            woke: tokio::sync::Notify::new(),
            idle_limit: std::sync::Mutex::new(AcpIdleLimit::default()),
            pid: std::sync::atomic::AtomicU32::new(0),
            compact_advertised: std::sync::atomic::AtomicBool::new(false),
            settled_steers: std::sync::Mutex::new(std::collections::VecDeque::new()),
        }
    }

    fn mode(&self) -> PermissionMode {
        *self.mode.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_config(&self) -> std::sync::MutexGuard<'_, Config> {
        self.config.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The idle-bound setting for a turn sent now; the worker resolves it against
    /// the session's provider default, so a later change applies to the next turn.
    fn idle_limit(&self) -> AcpIdleLimit {
        *self.idle_limit.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Emit what an extension notification reported, and remember the steers it settled.
    fn report(&self, events: Vec<DriverEvent>) {
        for event in events {
            if let DriverEvent::SteerSettled { steer_id, outcome } = &event {
                let mut settled = self.settled_steers.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if settled.len() == SETTLED_STEERS_KEPT {
                    settled.pop_front();
                }
                settled.push_back((steer_id.clone(), *outcome));
            }
            self.events.emit(event);
        }
    }

    fn lock_activity(&self) -> std::sync::MutexGuard<'_, turn::Activity> {
        self.activity.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Raise a card and return where its answer arrives. A dropped sender (the turn ended) reads as no answer.
    async fn ask(&self, kind: Ask, event: impl FnOnce(String) -> DriverEvent) -> oneshot::Receiver<ApprovalDecision> {
        let request_id = uuid::Uuid::new_v4().simple().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(request_id.clone(), (kind, tx));
        self.lock_activity().cards += 1;
        self.events.emit(event(request_id));
        rx
    }

    /// A card was answered (or its turn ended).
    fn card_closed(&self) {
        let mut activity = self.lock_activity();
        activity.cards = activity.cards.saturating_sub(1);
        activity.last_progress = tokio::time::Instant::now();
        activity.last_heard = activity.last_progress;
    }

    /// The turn ended: the agent no longer waits for any open card.
    async fn withdraw_all(&self) {
        let open: Vec<String> = self.pending.lock().await.drain().map(|(id, _)| id).collect();
        for request_id in open {
            self.events.emit(DriverEvent::PermissionWithdrawn { request_id, cause: None });
        }
    }

    /// The agent sent output with no turn open: it started a reply by itself, which opens one
    /// (`BACKGROUND_REPLIES`). Returns whether it did.
    fn open_background_turn(&self) -> bool {
        let mut activity = self.lock_activity();
        if activity.turn_open {
            return false;
        }
        activity.turn_open = true;
        activity.background = true;
        activity.reply_open = true;
        activity.last_progress = tokio::time::Instant::now();
        drop(activity);
        self.woke.notify_one();
        true
    }
}

/// Everything the worker needs to run the connection.
struct Connection<F> {
    flavor: Arc<F>,
    bin: PathBuf,
    config: SessionConfig,
    /// Koko's guide, which the flavor may put in the system prompt.
    guide: Option<String>,
    mcp_servers: Vec<McpServer>,
    /// The stdio stand-in for Koko's HTTP MCP server, when the agent cannot use HTTP ones.
    mcp_fallback: Option<McpServer>,
    shared: Arc<Shared>,
    stderr_tail: Arc<std::sync::Mutex<String>>,
    stderr_closed: tokio::sync::watch::Sender<bool>,
}

/// Synthetic message ids: one per contiguous run of agent chunks. By default a run ends where the
/// agent's own message id changes (T3 Code's `appendText`), keeping what it streamed so a V2 whole
/// message can replace it (T3 Code's `replaceText`). When `merge_without_tool` is set (for V1
/// flavors such as `agy acp` that emit per-step message ids without `whole` messages), consecutive
/// prose/thinking steps stay in one run when no tool call intervened, splitting only after a tool
/// call (`saw_tool`). When a split does occur, the session marks it with [`DriverEvent::ResponseBoundary`]
/// so the daemon opens a new message for it.
#[derive(Default)]
pub(crate) struct MessageIds {
    count: u64,
    open: bool,
    /// Another message began since the last run, and the session has not yet said so.
    split: bool,
    /// A tool call started since the open run began (V1 splits named messages only across tool work).
    saw_tool: bool,
    /// The agent's message ids of the last run's text and reasoning, kept after it ends.
    sources: [Option<String>; 2],
    /// The open run's text and reasoning.
    streamed: [String; 2],
}

/// Separate a V1 continuation step from the prior step when they join into one message.
fn join_message_boundary(previous: &str, next: &str) -> String {
    if previous.is_empty() || next.is_empty() || next.starts_with('\n') || previous.ends_with("\n\n") {
        return next.to_owned();
    }
    if previous.ends_with('\n') { format!("\n{next}") } else { format!("\n\n{next}") }
}

/// What a chunk carries: the message's text or its reasoning.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Part {
    Text = 0,
    Thinking = 1,
}

impl MessageIds {
    fn close(&mut self) {
        self.open = false;
        self.saw_tool = false;
    }

    fn current(&mut self) -> String {
        if !self.open {
            self.count += 1;
            self.open = true;
            self.saw_tool = false;
            self.sources = Default::default();
            self.streamed = Default::default();
        }
        format!("m{}", self.count)
    }

    /// The run a chunk of `part` belongs to, with `delta` added (possibly prefixed with a paragraph
    /// break when joining consecutive named steps). When `merge_without_tool` is false (default V1 and
    /// all V2), a new `source` always starts a new run; when true, a new `source` splits only if a
    /// tool call started since the run opened.
    fn chunk(&mut self, part: Part, source: Option<&str>, delta: &str, merge_without_tool: bool) -> (String, String) {
        let slot = part as usize;
        let slot_changed = matches!((source, &self.sources[slot]), (Some(source), Some(last)) if source != last);
        let any_changed = source.is_some_and(|source| self.sources.iter().flatten().any(|last| last != source));
        let should_split = if merge_without_tool { self.saw_tool && any_changed } else { slot_changed };
        if should_split {
            self.split = true;
            self.close();
        }
        let continued_new_source = !should_split && merge_without_tool && slot_changed;
        let id = self.current();
        if let Some(source) = source {
            self.sources[slot] = Some(source.to_owned());
        }
        let delta = if continued_new_source { join_message_boundary(&self.streamed[slot], delta) } else { delta.to_owned() };
        self.streamed[slot].push_str(&delta);
        (id, delta)
    }

    /// A whole message of `part`: it completes the open run it streamed into, replacing that part's
    /// text; any other is a new run holding it.
    fn whole(&mut self, part: Part, source: Option<&str>, text: String) -> DriverEvent {
        let slot = part as usize;
        if self.open && source.is_some() && self.sources[slot].as_deref() == source {
            self.close();
            self.streamed[slot] = text;
            let [streamed, thinking] = std::mem::take(&mut self.streamed);
            let thinking = (!thinking.is_empty()).then_some(thinking);
            return DriverEvent::MessageCompleted {
                message_id: format!("m{}", self.count),
                origin: EventOrigin::Root,
                text: streamed,
                thinking,
            };
        }
        self.split |= self.open;
        self.close();
        let (message_id, delta) = self.chunk(part, source, &text, false);
        match part {
            Part::Text => DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta },
            Part::Thinking => DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta },
        }
    }

    /// A tool call marks `saw_tool` on an open named run, and ends a run of unnamed chunks unless its
    /// text or reasoning stops inside a code fence or span, where ending it would break the Markdown
    /// (T3 Code's `closeTextStreamsForNewTool` and `acpUnnamedTextEndsInsideCode`). A named run goes on
    /// past it, so its whole message still replaces all of it. Text and reasoning share a run here, so
    /// it ends only where T3 Code ends both.
    fn tool_started(&mut self) {
        if self.open {
            self.saw_tool = true;
        }
        if self.sources.iter().zip(&self.streamed).all(|(source, text)| source.is_none() && !code_span::ends_inside_code(text)) {
            self.close();
        }
    }

    /// Whether a run ended for a new message since the last call.
    fn take_split(&mut self) -> bool {
        std::mem::take(&mut self.split)
    }
}

/// A prompt's own token usage as the turn's. ACP's `inputTokens` counts the cache read and
/// written, which Koko keeps apart; each count is clamped to what holds it. Counters that do not
/// parse read as no usage, so the turn stays unavailable rather than guessed.
pub(crate) fn per_turn_usage(usage: Option<&Value>) -> Usage {
    let Some(usage) = usage else { return Usage::default() };
    let number = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
    let input = number("inputTokens");
    let read = number("cachedReadTokens").min(input);
    let write = number("cachedWriteTokens").min(input - read);
    Usage {
        input_tokens: input - read - write,
        output_tokens: number("outputTokens"),
        cache_read_tokens: read,
        cache_write_tokens: write,
        ..Usage::default()
    }
}

/// A chunk's agent message id, and whether it is the whole message ([`wire::WHOLE_MESSAGE`], V2 only).
fn chunk_source(chunk: &agent_client_protocol::schema::v1::ContentChunk, v2: bool) -> (Option<String>, bool) {
    let whole = v2 && chunk.meta.as_ref().and_then(|meta| meta.get(wire::WHOLE_MESSAGE)).and_then(Value::as_bool) == Some(true);
    (chunk.message_id.as_ref().map(|id| id.to_string()), whole)
}

/// What `session/prompt`'s wait can do to the agent: cancel, and steer by sending the next prompt.
struct Control<'a, F> {
    cx: &'a ConnectionTo<Agent>,
    session_id: &'a SessionId,
    flavor: &'a F,
    shared: &'a Shared,
    started: std::time::Instant,
}

impl<'a, F: AcpFlavor> turn::PromptControl<'a> for Control<'a, F> {
    fn cancel(&mut self) {
        let _ = self.cx.send_notification(CancelNotification::new(self.session_id.clone()));
    }

    fn steer(&mut self, blocks: Vec<ContentBlock>) -> Option<(String, turn::PromptAnswer<'a>)> {
        Some(send_prompt(self.cx, self.session_id, self.flavor, self.shared, blocks, self.started))
    }

    fn interject(&mut self, id: String, text: String, reply: oneshot::Sender<Result<()>>) {
        let Some(request) = self.flavor.interjection(&self.session_id.0, &id, &text) else {
            let _ = reply.send(Err(DriverError::SteerFallback));
            return;
        };
        let sent = self.cx.send_request(request);
        // Answered off the turn's wait. A refused message is not lost: the daemon sends it as a follow-up.
        let spawned = self.cx.spawn(async move {
            let answer = sent.block_task().await.map(|_: Value| ()).map_err(|error| {
                tracing::debug!(%error, "the agent did not take a message into its turn");
                DriverError::SteerFallback
            });
            let _ = reply.send(answer);
            Ok(())
        });
        if let Err(error) = spawned {
            tracing::debug!(%error, "the connection closed before a steer was sent");
        }
    }
}

/// Send `session/prompt` with Koko's own prompt id: the id, and its answer as the turn's end.
fn send_prompt<'a, F: AcpFlavor>(
    cx: &'a ConnectionTo<Agent>,
    session_id: &SessionId,
    flavor: &'a F,
    shared: &'a Shared,
    blocks: Vec<ContentBlock>,
    started: std::time::Instant,
) -> (String, turn::PromptAnswer<'a>) {
    let prompt_id = format!("koko-{}", uuid::Uuid::new_v4().simple());
    let prompt = cx.send_request(PromptRequest::new(session_id.clone(), blocks).meta(flavor.prompt_meta(&prompt_id)));
    let answer = async move {
        match prompt.block_task().await {
            Ok(r) => {
                if let Some(context) = flavor.prompt_context(r.meta.as_ref()) {
                    let context = Some(context);
                    shared.events.emit(DriverEvent::UsageUpdated(ProviderUsage { context, limits: None, prompt_cache: None }));
                }
                let (usage, cost_usd) = flavor.turn_usage(r.meta.as_ref());
                let duration_ms = started.elapsed().as_millis() as u64;
                DriverEvent::TurnCompleted {
                    stop_reason: turn::stop_reason(r.stop_reason),
                    usage,
                    cost_usd,
                    duration_ms,
                    anchors: Default::default(),
                    partial: false,
                }
            }
            Err(e) => flavor.prompt_failure(&e),
        }
    };
    (prompt_id, Box::pin(answer))
}

/// The client's end of the agent's pipes, through the V2 translation ([`wire::Wire`]): what the
/// client writes reaches the agent's stdin translated, and the agent's stdout reaches the client
/// translated and rewritten by the flavor (`REWRITES_INCOMING`), with the answers the translation
/// gives in the agent's place. On V1 without a rewrite, lines pass as they are, but for a prompt
/// answer's usage ([`wire::keep_prompt_usage`]). A line that is not JSON passes as it is.
fn pipes<F: AcpFlavor>(
    flavor: Arc<F>,
    wire: Arc<wire::Wire>,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
) -> (tokio::io::DuplexStream, tokio::io::DuplexStream) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let (to_client, client_reads) = tokio::io::duplex(64 * 1024);
    let (client_writes, from_client) = tokio::io::duplex(64 * 1024);
    let to_client = Arc::new(Mutex::new(to_client));
    async fn send(to: &Mutex<tokio::io::DuplexStream>, lines: &[String]) -> bool {
        let mut to = to.lock().await;
        for line in lines {
            if to.write_all(line.as_bytes()).await.is_err() || to.write_all(b"\n").await.is_err() {
                return false;
            }
        }
        true
    }

    let (wire_in, client) = (wire.clone(), to_client.clone());
    tokio::spawn(async move {
        let mut stdout = tokio::io::BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            line.clear();
            match stdout.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let text = String::from_utf8_lossy(&line);
            let raw = text.trim_end_matches(['\n', '\r']);
            // An update kind the schema does not know fails typed
            // deserialization before any handler runs; keep its evidence here.
            unrecognized::capture_raw_line(F::KIND.as_str(), wire_in.generation(), raw);
            let out = if wire_in.passes_through() && !F::REWRITES_INCOMING && !wire::may_carry_prompt_usage(raw) {
                vec![raw.to_owned()]
            } else {
                match serde_json::from_str::<Value>(raw) {
                    Ok(message) => {
                        let mut out = Vec::new();
                        for mut message in wire_in.incoming(message) {
                            if F::REWRITES_INCOMING
                                && let Some(before) = flavor.rewrite_incoming(&mut message)
                            {
                                out.push(before.to_string());
                            }
                            out.push(message.to_string());
                        }
                        out
                    }
                    Err(_) => vec![raw.to_owned()],
                }
            };
            if !send(&client, &out).await {
                break;
            }
        }
        // The agent's output ended: so does the client's input.
        let _ = client.lock().await.shutdown().await;
    });

    tokio::spawn(async move {
        let mut from_client = tokio::io::BufReader::new(from_client);
        let mut stdin = stdin;
        let mut line = Vec::new();
        loop {
            line.clear();
            match from_client.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let text = String::from_utf8_lossy(&line);
            let raw = text.trim_end_matches(['\n', '\r']);
            let (to_agent, local) = match serde_json::from_str::<Value>(raw) {
                Ok(message) if !wire.passes_through() => {
                    let out = wire.outgoing(message);
                    (out.to_agent.iter().map(Value::to_string).collect(), out.to_client.iter().map(Value::to_string).collect())
                }
                _ => (vec![raw.to_owned()], vec![]),
            };
            let mut ok = true;
            for line in &to_agent {
                ok &= stdin.write_all(line.as_bytes()).await.is_ok() && stdin.write_all(b"\n").await.is_ok();
            }
            ok &= stdin.flush().await.is_ok();
            if !ok || !send(&to_client, &local).await {
                break;
            }
        }
    });
    (client_writes, client_reads)
}

/// A finished tool call: the flavor's output, with the edit's diff beside it.
fn tool_completed<F: AcpFlavor>(
    flavor: &F,
    status: Option<&str>,
    update: agent_client_protocol::schema::v1::ToolCallUpdate,
) -> DriverEvent {
    let diff = diff::content_diff(update.fields.content.as_ref());
    let (mut output, is_error) = flavor.tool_output(status, update.fields);
    // A flavor whose output is text (Antigravity's, as `-p` reports it) keeps it beside the diff;
    // an empty one is left out, so clients still see a result to open.
    if let (Some(_), Value::String(text)) = (&diff, &output) {
        output = if text.is_empty() { json!({}) } else { json!({ "output": text }) };
    }
    if let (Some(diff), Some(object)) = (diff, output.as_object_mut()) {
        object.entry("diff").or_insert(Value::String(diff));
    }
    DriverEvent::ToolCompleted { tool_call_id: update.tool_call_id.to_string(), output, is_error }
}

/// A subagent's update as its own transcript's events. Its message and tool ids carry its session id, so
/// they never meet the reply's or another subagent's.
pub(crate) fn child_events<F: AcpFlavor>(
    flavor: &F,
    ids: &mut MessageIds,
    session_id: &str,
    task_id: String,
    call_id: Option<String>,
    update: SessionUpdate,
) -> Vec<DriverEvent> {
    let origin = EventOrigin::Agent { task_id, provider_thread_id: Some(session_id.to_owned()) };
    let scoped = |id: &str| format!("{session_id}:{id}");
    match update {
        SessionUpdate::AgentMessageChunk(c) => {
            let (message_id, delta) = ids.chunk(Part::Text, chunk_source(&c, false).0.as_deref(), &wire::chunk_text(&c.content), false);
            vec![DriverEvent::TextDelta { message_id: scoped(&message_id), origin, delta }]
        }
        SessionUpdate::AgentThoughtChunk(c) => {
            let (message_id, delta) = ids.chunk(Part::Thinking, chunk_source(&c, false).0.as_deref(), &wire::chunk_text(&c.content), false);
            vec![DriverEvent::ThinkingDelta { message_id: scoped(&message_id), origin, delta }]
        }
        SessionUpdate::ToolCall(call) if !flavor.hides_tool(call.meta.as_ref()) => {
            ids.tool_started();
            let (name, input) = flavor.tool_call(&call);
            vec![DriverEvent::ToolStarted(ToolCall { id: scoped(&call.tool_call_id.0), name, input, parent_id: call_id })]
        }
        SessionUpdate::ToolCallUpdate(update) if !flavor.hides_tool(update.meta.as_ref()) => {
            let status = match update.fields.status {
                Some(ToolCallStatus::Completed) => "completed",
                Some(ToolCallStatus::Failed) => "failed",
                _ => return Vec::new(),
            };
            let mut update = update;
            update.tool_call_id = scoped(&update.tool_call_id.0).into();
            vec![tool_completed(flavor, Some(status), update)]
        }
        // Its prompt is the spawning call's own input, and its modes and commands are not the thread's.
        _ => Vec::new(),
    }
}

/// Set the model and effort through the session's config options: the model now in use, or (when it
/// couldn't be set) the model to report and a notice. `starting` words the notice for a new session.
async fn apply_config<F: AcpFlavor>(
    cx: &ConnectionTo<Agent>,
    session_id: &SessionId,
    flavor: &F,
    shared: &Shared,
    model: Option<String>,
    effort: Option<&str>,
) -> std::result::Result<Option<String>, (Option<String>, String)> {
    let set = async |id: &str, value: &str| {
        let set = cx
            .send_request(SetSessionConfigOptionRequest::new(
                session_id.clone(),
                id.to_owned(),
                SessionConfigValueId::new(value.to_owned()),
            ))
            .block_task()
            .await;
        if let Ok(set) = &set {
            shared.lock_config().options = set.config_options.clone();
        }
        set
    };
    let options = shared.lock_config().options.clone();
    if let Some(selection) = flavor.config_selection(model.as_deref(), effort, &options) {
        for (id, value) in &selection.writes {
            if let Err(e) = set(id, value).await
                && !F::KEEPS_UNSET_MODEL
            {
                let wanted = model.as_deref().unwrap_or(value);
                return Err((None, format!("{} could not switch to {wanted}: {e}. It is using its default model.", flavor.name())));
            }
        }
        return Ok(selection.model);
    }
    let mut model = model;
    let mut notice = None;
    if let Some(wanted) = model.clone()
        && let Err(e) = set("model", &wanted).await
        && !F::KEEPS_UNSET_MODEL
    {
        notice = Some(format!("{} could not switch to {wanted}: {e}. It is using its default model.", flavor.name()));
        model = None;
    }
    if let (Some(effort), Some(option)) = (effort, flavor.effort_option(&options)) {
        let _ = set(&option, effort).await;
    }
    match notice {
        Some(notice) => Err((model, notice)),
        None => Ok(model),
    }
}

impl<F: AcpFlavor> Connection<F> {
    async fn run(self, mut commands: mpsc::Receiver<SessionCommand>, bound: oneshot::Sender<Result<Bound>>) -> Result<()> {
        let Connection { flavor, bin, config, guide, mcp_servers, mcp_fallback, shared, stderr_tail, stderr_closed: stderr_closed_tx } =
            self;
        let mut bound = Some(bound);
        let timings = turn::Timings::for_session::<F>(&config);

        let mut cmd = flavor.command(&bin, &config);
        cmd.current_dir(&config.cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(error) => {
                // The caller gets the reason itself (a missing or busy binary), not "exited during startup".
                let message = error.to_string();
                if let Some(b) = bound.take() {
                    let _ = b.send(Err(DriverError::Io(error)));
                }
                return Err(DriverError::Protocol(message));
            }
        };
        let pid = child.id().expect("spawned ACP agent");
        let _tree = crate::process_tree::ProcessTree::new(pid);
        shared.pid.store(pid, std::sync::atomic::Ordering::Relaxed);
        // Cleared however the connection ends: the process is killed with it.
        struct Gone<'a>(&'a std::sync::atomic::AtomicU32);
        impl Drop for Gone<'_> {
            fn drop(&mut self) {
                self.0.store(0, std::sync::atomic::Ordering::Relaxed);
            }
        }
        let _gone = Gone(&shared.pid);
        let stdin = child.stdin.take().ok_or_else(|| DriverError::Protocol("no stdin".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| DriverError::Protocol("no stdout".into()))?;
        let mut stderr_closed = stderr_closed_tx.subscribe();
        if let Some(stderr) = child.stderr.take() {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncBufReadExt;
                let mut lines = tokio::io::BufReader::new(stderr).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    tracing::debug!(target: "provider.stderr", "{l}");
                    remember_stderr(&tail, &l);
                }
                let _ = stderr_closed_tx.send(true);
            });
        }
        let wire = Arc::new(wire::Wire::default());
        let (outgoing, incoming) = pipes(flavor.clone(), wire.clone(), stdin, stdout);
        let agent = ByteStreams::new(outgoing.compat_write(), incoming.compat());
        let _child_guard = child; // killed on drop when the connection ends

        let cwd = config.cwd.clone();
        let messages = Arc::new(Mutex::new(MessageIds::default()));
        // Each subagent streams its own messages (`CHILD_SESSIONS`).
        let children: Arc<Mutex<HashMap<String, MessageIds>>> = Arc::default();
        // Nested sessions a plain ACP agent runs its subagents in. A resumed
        // root is known before the load replays; a new one binds below.
        let nested = Arc::new(std::sync::Mutex::new(nested::NestedSessions::new(config.resume_session_id.clone())));
        // `session/load` replays the whole conversation as updates; those are history, not new output.
        // Their arrival times tell when the replay has gone quiet.
        let loading = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let last_replay: Arc<std::sync::Mutex<Option<tokio::time::Instant>>> = Arc::new(std::sync::Mutex::new(None));
        // The agent's own "this prompt is done" notices, for a prompt whose RPC never answers.
        let (completions_tx, mut completions) = mpsc::channel::<F::Completion>(64);

        let on_update = {
            let (flavor, shared, events, messages, children, loading, last_replay, wire, nested) = (
                flavor.clone(),
                shared.clone(),
                shared.events.clone(),
                messages.clone(),
                children.clone(),
                loading.clone(),
                last_replay.clone(),
                wire.clone(),
                nested.clone(),
            );
            async move |n: SessionNotification, _cx| {
                if F::CHILD_SESSIONS
                    && let Some((task_id, call_id)) = flavor.child_task(&n.session_id.0)
                {
                    // A subagent at work is the turn at work, so the silence watchdog hears it too.
                    if is_progress(&n.update) {
                        shared.lock_activity().progressed();
                    }
                    let child = n.session_id.to_string();
                    let mut children = children.lock().await;
                    let ids = children.entry(child.clone()).or_default();
                    for event in child_events(&*flavor, ids, &child, task_id, call_id, n.update) {
                        shared.events.emit(event);
                    }
                    return Ok(());
                }
                if F::NESTED_SESSIONS && !F::CHILD_SESSIONS {
                    let observed = {
                        let mut nested = nested.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        // A nested session replaying with the load is history,
                        // like the root's own replay.
                        if nested.is_child(&n.session_id.0) && loading.load(std::sync::atomic::Ordering::Relaxed) {
                            return Ok(());
                        }
                        nested.observe(&n.session_id.0, &n.update)
                    };
                    if let Some((task_id, started)) = observed {
                        if is_progress(&n.update) {
                            shared.lock_activity().progressed();
                        }
                        for event in started {
                            shared.events.emit(event);
                        }
                        let child = n.session_id.to_string();
                        let mut children = children.lock().await;
                        let ids = children.entry(child.clone()).or_default();
                        for event in child_events(&*flavor, ids, &child, task_id, None, n.update) {
                            shared.events.emit(event);
                        }
                        return Ok(());
                    }
                }
                let v2 = wire.generation() == Some(wire::Generation::V2);
                // The agent's config options are its state, whenever they change.
                if let SessionUpdate::ConfigOptionUpdate(update) = &n.update {
                    shared.lock_config().options = update.config_options.clone();
                }
                if let SessionUpdate::AvailableCommandsUpdate(update) = &n.update {
                    shared.compact_advertised.store(
                        update.available_commands.iter().any(|command| command.name == "compact"),
                        std::sync::atomic::Ordering::Relaxed,
                    );
                }
                if loading.load(std::sync::atomic::Ordering::Relaxed) {
                    if is_replay_activity(&n.update)
                        && let Ok(mut last) = last_replay.lock()
                    {
                        *last = Some(tokio::time::Instant::now());
                    }
                    // Commands and context usage are the session's state, not its history.
                    if !matches!(n.update, SessionUpdate::AvailableCommandsUpdate(_) | SessionUpdate::UsageUpdate(_)) {
                        return Ok(());
                    }
                }
                let output = matches!(
                    n.update,
                    SessionUpdate::AgentMessageChunk(_)
                        | SessionUpdate::AgentThoughtChunk(_)
                        | SessionUpdate::ToolCall(_)
                        | SessionUpdate::ToolCallUpdate(_)
                );
                let stale_tool = {
                    let mut activity = shared.lock_activity();
                    // A late update for a tool from an earlier turn is stale: it
                    // neither refreshes the idle clock nor pauses the watchdog
                    // as a running tool in this turn.
                    let stale_tool = match &n.update {
                        SessionUpdate::ToolCallUpdate(update) => activity.is_stale_tool(&update.tool_call_id.to_string()),
                        _ => false,
                    };
                    // Only real turn progress resets the idle clock: mode, config, usage,
                    // command and session-info updates are heartbeat-style state, and a
                    // finished-but-unsettled prompt must not be kept alive by them.
                    if is_progress(&n.update) && !stale_tool {
                        activity.progressed();
                    }
                    match &n.update {
                        SessionUpdate::ToolCall(call) if matches!(call.status, ToolCallStatus::Completed | ToolCallStatus::Failed) => {
                            activity.tool_announced(&call.tool_call_id.to_string(), None);
                        }
                        SessionUpdate::ToolCall(call) => {
                            activity.tool_announced(&call.tool_call_id.to_string(), Some(flavor.tool_outlives_prompt(call)));
                        }
                        SessionUpdate::ToolCallUpdate(update)
                            if !stale_tool && matches!(update.fields.status, Some(ToolCallStatus::Completed | ToolCallStatus::Failed)) =>
                        {
                            activity.tool_updated(&update.tool_call_id.to_string(), None);
                        }
                        // Some agents announce a running tool only through updates, with no
                        // tool_call first. It is still work, however quiet, so the watchdog
                        // pauses for it. An update with no status says nothing either way.
                        SessionUpdate::ToolCallUpdate(update)
                            if !stale_tool
                                && matches!(update.fields.status, Some(ToolCallStatus::Pending | ToolCallStatus::InProgress)) =>
                        {
                            activity.tool_updated(&update.tool_call_id.to_string(), Some(false));
                        }
                        SessionUpdate::UsageUpdate(_) => activity.reply_open = false,
                        _ => {}
                    }
                    if output && !stale_tool {
                        activity.reply_open = true;
                    }
                    stale_tool
                };
                if F::PLAN_AS_TOOL
                    && let SessionUpdate::Plan(plan) = &n.update
                {
                    // Each update is the whole plan, shown like any harness's plan tool.
                    let id = format!("plan:{}", uuid::Uuid::new_v4().simple());
                    let input = json!({ "plan": plan.entries });
                    let call = ToolCall { id: id.clone(), name: "update_plan".into(), input: input.clone(), parent_id: None };
                    events.emit(DriverEvent::ToolStarted(call));
                    events.emit(DriverEvent::ToolCompleted { tool_call_id: id, output: input, is_error: false });
                    return Ok(());
                }
                // A reply the agent starts by itself, with no prompt open, is a turn of its own.
                if F::BACKGROUND_REPLIES && output && !stale_tool && shared.open_background_turn() {
                    events.emit(DriverEvent::ResponseStarted);
                }
                let merge_without_tool = F::MERGE_CONSECUTIVE_V1_MESSAGES && !v2;
                let event = match n.update {
                    SessionUpdate::AgentMessageChunk(c) => {
                        if F::AGENT_IMAGES
                            && let ContentBlock::Image(image) = &c.content
                        {
                            let source = format!("data:{};base64,{}", image.mime_type, image.data);
                            let image =
                                DriverEvent::ImageReceived { id: uuid::Uuid::new_v4().to_string(), origin: EventOrigin::Root, source };
                            events.emit(image);
                        }
                        let (source, whole) = chunk_source(&c, v2);
                        // An image Koko shows needs no placeholder; any other block that is not text
                        // reads as T3 Code's (`acpContentBlockDisplayText`).
                        if F::AGENT_IMAGES && matches!(c.content, ContentBlock::Image(_)) {
                            None
                        } else if whole {
                            Some(messages.lock().await.whole(Part::Text, source.as_deref(), wire::chunk_text(&c.content)))
                        } else {
                            let delta = wire::chunk_text(&c.content);
                            let (message_id, delta) =
                                messages.lock().await.chunk(Part::Text, source.as_deref(), &delta, merge_without_tool);
                            Some(DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta })
                        }
                    }
                    SessionUpdate::AgentThoughtChunk(c) => {
                        let (source, whole) = chunk_source(&c, v2);
                        let text = wire::chunk_text(&c.content);
                        if whole {
                            Some(messages.lock().await.whole(Part::Thinking, source.as_deref(), text))
                        } else {
                            let (message_id, delta) =
                                messages.lock().await.chunk(Part::Thinking, source.as_deref(), &text, merge_without_tool);
                            Some(DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta })
                        }
                    }
                    SessionUpdate::ToolCall(tc) if flavor.hides_tool(tc.meta.as_ref()) => None,
                    SessionUpdate::ToolCallUpdate(u) if flavor.hides_tool(u.meta.as_ref()) => None,
                    SessionUpdate::ToolCall(tc) => {
                        messages.lock().await.tool_started();
                        let (name, mut input) = flavor.tool_call(&tc);
                        // Some ACP edits identify their files only in locations. Keep MCP arguments intact.
                        if tc.kind == ToolKind::Edit
                            && !tc.locations.is_empty()
                            && !name.starts_with("mcp__")
                            && let Some(fields) = input.as_object_mut()
                        {
                            fields.insert("locations".into(), json!(tc.locations));
                        }
                        Some(DriverEvent::ToolStarted(ToolCall { id: tc.tool_call_id.to_string(), name, input, parent_id: None }))
                    }
                    SessionUpdate::ToolCallUpdate(u) => {
                        let status = u.fields.status.map(|s| format!("{s:?}").to_lowercase());
                        if matches!(status.as_deref(), Some("completed") | Some("failed")) {
                            Some(tool_completed(&*flavor, status.as_deref(), u))
                        } else {
                            None
                        }
                    }
                    SessionUpdate::AvailableCommandsUpdate(update) => Some(command_update(update)),
                    SessionUpdate::UsageUpdate(u) => {
                        let context = Some(ContextUsage { used_tokens: u.used, window_tokens: u.size });
                        Some(DriverEvent::UsageUpdated(ProviderUsage { context, limits: None, prompt_cache: None }))
                    }
                    other => flavor.other_update(other),
                };
                if let Some(event) = event {
                    // A new message of the agent's is a new block, not more of the one before.
                    if messages.lock().await.take_split() {
                        events.emit(DriverEvent::ResponseBoundary);
                    }
                    events.emit(event);
                }
                Ok(())
            }
        };

        let on_notice = {
            let (flavor, shared) = (flavor.clone(), shared.clone());
            async move |n: UntypedMessage, _cx| {
                let reported = flavor.notice_events(&n.method, &n.params);
                if !reported.is_empty() {
                    shared.report(reported);
                } else if let Some(complete) = flavor.completion(&n.method, &n.params) {
                    let _ = completions_tx.try_send(complete);
                } else if !flavor.recognizes_notice(&n.method, &n.params) {
                    // Not used, and not this flavor's own housekeeping either:
                    // keep it as bounded, redacted diagnostics instead of
                    // dropping it silently.
                    unrecognized::capture_extension(F::KIND.as_str(), &n.method, &n.params);
                }
                Ok(())
            }
        };

        let on_permission = {
            let (flavor, shared, nested) = (flavor.clone(), shared.clone(), nested.clone());
            async move |req: RequestPermissionRequest, responder: Responder<RequestPermissionResponse>, cx: ConnectionTo<Agent>| {
                if F::BACKGROUND_REPLIES && shared.open_background_turn() {
                    shared.events.emit(DriverEvent::ResponseStarted);
                }
                let ask =
                    flavor.permission_question(&req).or_else(|| PlanExitAsk::parse(&req).map(|ask| Box::new(ask) as Box<dyn ExtensionAsk>));
                if let Some(ask) = ask {
                    let rx = shared.ask(ask.kind(), |request_id| ask.card(request_id)).await;
                    let shared = shared.clone();
                    return cx.spawn(async move {
                        let decision = rx.await.ok();
                        shared.card_closed();
                        let response = serde_json::from_value(ask.response(decision)).unwrap_or_else(|_| cancelled());
                        let _ = responder.respond(response);
                        Ok(())
                    });
                }
                let plan_turn = *shared.plan_turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if !plan_turn && let Some(response) = flavor.auto_permission(shared.mode(), &req, &shared.cwd) {
                    return responder.respond(response);
                }
                let card = flavor.permission_card(&req, &shared.cwd);
                // A subagent's call is shown under its session's id (`child_events`).
                let child = (F::CHILD_SESSIONS && flavor.child_task(&req.session_id.0).is_some())
                    || (F::NESTED_SESSIONS
                        && !F::CHILD_SESSIONS
                        && nested.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_child(&req.session_id.0));
                let tool_call_id = req.tool_call.tool_call_id.to_string();
                let tool_call_id = if child { format!("{}:{tool_call_id}", req.session_id) } else { tool_call_id };
                let rx = shared
                    .ask(Ask::Permission, |request_id| DriverEvent::PermissionRequest {
                        request_id,
                        tool_call_id: Some(tool_call_id),
                        tool_name: card.tool_name,
                        input: card.input,
                        summary: card.summary,
                        suggestions: vec![],
                    })
                    .await;
                // Wait off the dispatch loop: the agent's updates and the prompt's answer keep flowing meanwhile.
                let options = req.options;
                let (flavor, events, shared) = (flavor.clone(), shared.events.clone(), shared.clone());
                cx.spawn(async move {
                    let decision = rx.await.ok();
                    shared.card_closed();
                    let (response, notice) = flavor.permission_answer(&options, decision.as_ref());
                    if let Some(text) = notice {
                        events.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None });
                    }
                    let _ = responder.respond(response);
                    Ok(())
                })
            }
        };

        let on_extension = {
            let (flavor, shared) = (flavor.clone(), shared.clone());
            async move |req: UntypedMessage, responder: Responder<Value>, cx: ConnectionTo<Agent>| {
                let Some(extension) =
                    flavor.extension_request(&req.method, &req.params).or_else(|| elicitation::parse(&req.method, &req.params))
                else {
                    // Still answered method-not-found below; the capture only
                    // keeps the evidence of what was asked.
                    unrecognized::capture_extension(F::KIND.as_str(), &req.method, &req.params);
                    return Ok(Handled::No { message: (req, responder), retry: false });
                };
                match extension {
                    Extension::Reply(reply) => {
                        let _ = responder.respond(reply);
                    }
                    Extension::Ask(ask) => {
                        let rx = shared.ask(ask.kind(), |request_id| ask.card(request_id)).await;
                        let shared = shared.clone();
                        cx.spawn(async move {
                            let decision = rx.await.ok();
                            shared.card_closed();
                            let _ = responder.respond(ask.response(decision));
                            Ok(())
                        })?;
                    }
                }
                Ok(Handled::Yes)
            }
        };

        let result = Client
            .builder()
            .name("koko")
            .on_receive_notification(on_update, on_receive_notification!())
            .on_receive_notification(on_notice, on_receive_notification!())
            .on_receive_request(on_permission, on_receive_request!())
            .on_receive_request(on_extension, on_receive_request!())
            .connect_with(agent, async |cx: ConnectionTo<Agent>| {
                let init = turn::within(
                    timings.startup,
                    cx.send_request(
                        InitializeRequest::new(ProtocolVersion::V1)
                            .client_capabilities(ClientCapabilities::new())
                            .client_info(flavor.client_info())
                            .meta(flavor.initialize_meta()),
                    )
                    .block_task(),
                )
                .await;
                let init = match init {
                    Some(Ok(init)) => init,
                    None => {
                        let detail = stall_detail("initialize", timings.startup);
                        return Err(fail_startup(&mut bound, flavor.startup_error(Startup::Initialize, &detail, "")));
                    }
                    Some(Err(e)) => {
                        // An agent that quit (an option it doesn't know, a crash) has said why on stderr.
                        startup::stderr_settled(&mut stderr_closed).await;
                        let stderr = stderr_text(&stderr_tail);
                        let detail = if stderr.is_empty() { format!("initialize: {e}") } else { format!("initialize: {e}\n{stderr}") };
                        return Err(fail_startup(&mut bound, flavor.startup_error(Startup::Initialize, &detail, &stderr)));
                    }
                };
                flavor.initialized(&init);
                let method = flavor.auth_method().filter(|method| init.auth_methods.iter().any(|m| m.id().to_string() == *method));
                if let Some(method) = method.map(str::to_owned) {
                    let _ = cx.send_request(AuthenticateRequest::new(method)).block_task().await;
                }

                // An agent that reported no HTTP MCP support cannot use Koko's HTTP server: it is
                // skipped (the stdio fallback stands in when there is one) and the session says
                // so once, instead of the tools silently never appearing.
                let (mcp_servers, mcp_notice) = {
                    let (servers, skipped) = content::adapt_mcp_servers(mcp_servers, wire.mcp_transports(), mcp_fallback);
                    let notice = skipped.map(|skipped| content::skipped_mcp_notice(flavor.name(), &skipped));
                    (servers, notice)
                };

                let mut session_meta = flavor.session_meta(&init, &config);
                // A new conversation's guide goes in the system prompt when this agent takes one there; a
                // resumed one that lacks it gets it on its next prompt, which reaches it for certain.
                let guide_meta = guide
                    .as_deref()
                    .filter(|_| config.resume_session_id.is_none())
                    .and_then(|guide| flavor.system_prompt_meta(&init, guide));
                let guide_in_system_prompt = guide_meta.is_some();
                if let Some(extra) = guide_meta {
                    session_meta.get_or_insert_with(Meta::new).extend(extra);
                }
                let session_id = match &config.resume_session_id {
                    Some(id) => {
                        loading.store(true, std::sync::atomic::Ordering::Relaxed);
                        let request = LoadSessionRequest::new(id.clone(), cwd.clone()).mcp_servers(mcp_servers.clone()).meta(session_meta);
                        let load = cx.send_request(request).block_task();
                        match turn::await_session_load(load, &last_replay, timings.replay_idle, timings.load_timeout, timings.load_stall).await {
                            turn::LoadOutcome::Answered(Ok(loaded)) => {
                                loading.store(false, std::sync::atomic::Ordering::Relaxed);
                                let mut state = shared.lock_config();
                                state.modes = loaded.modes;
                                if let Some(options) = loaded.config_options {
                                    state.options = options;
                                }
                                drop(state);
                                SessionId::from(id.clone())
                            }
                            // A quiet replay only ends the wait: the agent may still be replaying, so its updates
                            // stay history until the first prompt is sent.
                            turn::LoadOutcome::ReplayIdle => SessionId::from(id.clone()),
                            // A fresh session here would silently drop the conversation, so the thread is told
                            // it could not be resumed.
                            turn::LoadOutcome::Answered(Err(e)) => {
                                let error = flavor.startup_error(Startup::Resume, &format!("session/load {id}: {e}"), "");
                                return Err(fail_startup(&mut bound, error));
                            }
                            turn::LoadOutcome::TimedOut => {
                                let detail = match (timings.load_timeout, timings.load_stall) {
                                    (Some(timeout), _) => {
                                        format!("session/load {id}: no answer or replay in {} seconds", timeout.as_secs())
                                    }
                                    (None, Some(stall)) => {
                                        format!("session/load {id}: no answer or replay progress for {}", idle_words(stall))
                                    }
                                    (None, None) => format!("session/load {id}: no answer or replay"),
                                };
                                return Err(fail_startup(&mut bound, flavor.startup_error(Startup::ResumeTimedOut, &detail, "")));
                            }
                        }
                    }
                    None => {
                        let request = NewSessionRequest::new(cwd.clone()).mcp_servers(mcp_servers.clone()).meta(session_meta.clone());
                        let mut created = turn::within(timings.startup, cx.send_request(request).block_task()).await;
                        if let Some(Err(e)) = &created
                            && i32::from(e.code) == AUTH_REQUIRED
                            && let Some(method) = flavor.auth_on_required(&init)
                            // Signing in waits on the person, so authenticate keeps no bound;
                            // the retried `session/new` is bounded again.
                            && cx.send_request(AuthenticateRequest::new(method)).block_task().await.is_ok()
                        {
                            let request = NewSessionRequest::new(cwd.clone()).mcp_servers(mcp_servers).meta(session_meta);
                            created = turn::within(timings.startup, cx.send_request(request).block_task()).await;
                        }
                        match created {
                            None => {
                                let detail = stall_detail("session/new", timings.startup);
                                return Err(fail_startup(&mut bound, flavor.startup_error(Startup::NewSession, &detail, "")));
                            }
                            Some(Ok(created)) => {
                                let mut state = shared.lock_config();
                                state.modes = created.modes;
                                if let Some(options) = created.config_options {
                                    state.options = options;
                                }
                                drop(state);
                                created.session_id
                            }
                            Some(Err(e)) => {
                                let error = flavor.startup_error(Startup::NewSession, &format!("session/new: {e}"), "");
                                return Err(fail_startup(&mut bound, error));
                            }
                        }
                    }
                };

                let modes = shared.lock_config().modes.clone();
                if let Some(mode) = flavor.session_mode_in(config.permission_mode, modes.as_ref())
                    && turn::within(timings.startup, cx.send_request(SetSessionModeRequest::new(session_id.clone(), mode)).block_task())
                        .await
                        .is_none()
                {
                    let detail = stall_detail("session/set_mode", timings.startup);
                    return Err(fail_startup(&mut bound, flavor.startup_error(Startup::NewSession, &detail, "")));
                }
                // A model that cannot be set must not pass as the one in use, unless the flavor says otherwise.
                let applied = turn::within(
                    timings.startup,
                    apply_config::<F>(&cx, &session_id, &*flavor, &shared, config.model.clone(), config.effort.as_deref()),
                )
                .await;
                let (model, model_notice) = match applied {
                    Some(Ok(model)) => (model, None),
                    Some(Err((model, notice))) => (model, Some(notice)),
                    None => {
                        let detail = stall_detail("session/set_config_option", timings.startup);
                        return Err(fail_startup(&mut bound, flavor.startup_error(Startup::NewSession, &detail, "")));
                    }
                };

                {
                    let state = shared.lock_config();
                    let protocol = wire.generation().unwrap_or(wire::Generation::V1).number();
                    flavor.session_bound(&init, protocol, state.modes.as_ref(), &state.options);
                }
                nested.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).bind(&session_id.0);
                if let Some(b) = bound.take() {
                    let _ = b.send(Ok(Bound { steers: flavor.steers_with_prompt(&init), guide_in_system_prompt }));
                }
                shared.events.emit(DriverEvent::SessionBound { session_id: session_id.to_string(), model });
                if let Some(text) = model_notice {
                    shared.events.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None });
                }
                if let Some(text) = mcp_notice {
                    shared.events.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None });
                }

                let silent = |silent_for: Duration| flavor.silent_failure(silent_for);
                // The setting snapshot a prompt was sent with resolves against this
                // session's provider default, unless the env pin overrides both.
                let watch = |held: Option<DriverEvent>, idle_limit: AcpIdleLimit| {
                    let inactivity = timings.inactivity_for(idle_limit);
                    (F::BACKGROUND_REPLIES || inactivity.is_some()).then(|| turn::Watch {
                        activity: &shared.activity,
                        holds: F::BACKGROUND_REPLIES,
                        inactivity,
                        silent: &silent,
                        held,
                    })
                };
                // A turn ended: the next output opens a new message, and a new turn if no prompt is open.
                let turn_ended = async |event: DriverEvent| {
                    {
                        let mut activity = shared.lock_activity();
                        activity.turn_open = false;
                        activity.background = false;
                        // A tool whose completion never came (a stopped or failed turn, a missed update)
                        // must not hold or keep busy the turns after this one, and a
                        // late update for it must not refresh a later turn's clock.
                        activity.end_turn_tools();
                    }
                    shared.withdraw_all().await;
                    // Nested subagents settle with the turn that opened them,
                    // before the turn's own end is reported.
                    if F::NESTED_SESSIONS && !F::CHILD_SESSIONS {
                        let status = match &event {
                            DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. } => RuntimeTaskStatus::Stopped,
                            DriverEvent::TurnCompleted { stop_reason: StopReason::Error, .. } | DriverEvent::TurnFailed { .. } => {
                                RuntimeTaskStatus::Failed
                            }
                            _ => RuntimeTaskStatus::Completed,
                        };
                        let settled = nested.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).finish(status);
                        for event in settled {
                            shared.events.emit(event);
                        }
                    }
                    shared.events.emit(event);
                    messages.lock().await.close();
                };
                let mut next_command: Option<SessionCommand> = None;
                let mut process_gone = stderr_closed.clone();
                loop {
                    let gone = F::ENDS_WITH_PROCESS && *process_gone.borrow();
                    if gone {
                        return Err(agent_client_protocol::Error::from(anyhow::anyhow!("{} exited", flavor.name())));
                    }
                    let cmd = match next_command.take() {
                        Some(cmd) => cmd,
                        None => tokio::select! {
                            cmd = commands.recv() => match cmd {
                                Some(cmd) => cmd,
                                None => break,
                            },
                            // The agent's process is gone: nothing more will come on this connection.
                            () = async { let _ = process_gone.wait_for(|closed| *closed).await; }, if F::ENDS_WITH_PROCESS => continue,
                            // The agent started a reply by itself: settle it as a turn of its own.
                            () = shared.woke.notified(), if F::BACKGROUND_REPLIES => {
                                if !shared.lock_activity().background {
                                    continue;
                                }
                                let started = std::time::Instant::now();
                                let held = DriverEvent::TurnCompleted {
                                    stop_reason: StopReason::Completed,
                                    usage: Usage::default(),
                                    cost_usd: None,
                                    duration_ms: 0,
                                    anchors: Default::default(),
                                    partial: false,
};
                                let control = Control { cx: &cx, session_id: &session_id, flavor: &*flavor, shared: &shared, started };
                                let settled = turn::settle_watched(
                                    std::future::pending(),
                                    "",
                                    started,
                                    &mut completions,
                                    &mut commands,
                                    timings.cancel_grace,
                                    control,
                                    watch(Some(held), shared.idle_limit()),
                                )
                                .await;
                                turn_ended(settled.event).await;
                                if settled.close {
                                    break;
                                }
                                next_command = settled.next.map(|(blocks, idle_limit)| SessionCommand::Prompt { blocks, idle_limit });
                                continue;
                            }
                        },
                    };
                    match cmd {
                        SessionCommand::Prompt { blocks, idle_limit } => {
                            // Whatever a resume still replays after this is this prompt's output.
                            loading.store(false, std::sync::atomic::Ordering::Relaxed);
                            // A model or effort picked since the last prompt applies to this one.
                            if F::CONFIG_AT_NEXT_PROMPT && std::mem::take(&mut shared.lock_config().stale) {
                                let (model, effort) = {
                                    let state = shared.lock_config();
                                    (state.model.clone(), state.effort.clone())
                                };
                                let (model, notice) =
                                    match apply_config::<F>(&cx, &session_id, &*flavor, &shared, model, effort.as_deref()).await {
                                        Ok(model) => (model, None),
                                        Err((model, notice)) => (model, Some(notice)),
                                    };
                                shared.events.emit(DriverEvent::SessionBound { session_id: session_id.to_string(), model });
                                if let Some(text) = notice {
                                    shared.events.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None });
                                }
                            }
                            let mark = flavor.prompt_mark(&session_id.0);
                            let started = std::time::Instant::now();
                            messages.lock().await.close();
                            {
                                let mut activity = shared.lock_activity();
                                activity.turn_open = true;
                                activity.background = false;
                                activity.reply_open = false;
                                activity.last_progress = tokio::time::Instant::now();
                            }
                            let (prompt_id, answer) = send_prompt(&cx, &session_id, &*flavor, &shared, blocks, started);
                            let control = Control { cx: &cx, session_id: &session_id, flavor: &*flavor, shared: &shared, started };
                            let settled = turn::settle_watched(
                                answer,
                                &prompt_id,
                                started,
                                &mut completions,
                                &mut commands,
                                timings.cancel_grace,
                                control,
                                watch(None, idle_limit),
                            )
                            .await;
                            let event = flavor.prompt_outcome(&session_id.0, mark, settled.event);
                            if let Some(delta) = flavor.released_text() {
                                let message_id = messages.lock().await.current();
                                shared.events.emit(DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta });
                            }
                            turn_ended(event).await;
                            if settled.close {
                                break;
                            }
                        }
                        // The turn it was meant for has ended: the daemon sends it as a follow-up.
                        SessionCommand::Steer { reply, .. } | SessionCommand::Interject { reply, .. } => {
                            let _ = reply.send(Err(DriverError::SteerFallback));
                        }
                        SessionCommand::Cancel => {
                            let _ = cx.send_notification(CancelNotification::new(session_id.clone()));
                        }
                        SessionCommand::SetMode { mode, id, reply } => {
                            let set = cx.send_request(SetSessionModeRequest::new(session_id.clone(), id)).block_task().await;
                            if set.is_ok() && F::POLICY_FOLLOWS_MODE {
                                *shared.mode.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = mode;
                            }
                            let _ = reply.send(set.map(|_| ()).map_err(|e| DriverError::Protocol(e.to_string())));
                        }
                        SessionCommand::SetConfig { id, value, reply } => {
                            let set = cx
                                .send_request(SetSessionConfigOptionRequest::new(session_id.clone(), id, value.as_str()))
                                .block_task()
                                .await;
                            if let Ok(set) = &set {
                                shared.lock_config().options = set.config_options.clone();
                            }
                            let _ = reply.send(set.map(|_| ()).map_err(|e| DriverError::Protocol(e.to_string())));
                        }
                        SessionCommand::Close => break,
                    }
                }
                Ok(())
            })
            .await;

        result.map_err(|e| DriverError::Protocol(format!("{}{e}", F::ERROR_PREFIX)))
    }
}

/// A running ACP session.
pub(crate) struct Handle<F> {
    flavor: Arc<F>,
    commands: mpsc::Sender<SessionCommand>,
    /// Koko's guide, until the first prompt that can carry it is sent.
    guide: Mutex<Option<String>>,
    shared: Arc<Shared>,
    /// The agent carries a running turn on with the next prompt.
    steers: bool,
    /// Messages the agent took into its turn and has not yet said it read (`INTERJECTS`).
    pending_steers: std::sync::Mutex<std::collections::HashSet<String>>,
    /// Changes (closes) when the worker has ended.
    closed: tokio::sync::watch::Receiver<()>,
    worker: crate::process_tree::SessionTask,
}

impl<F: AcpFlavor> Handle<F> {
    fn closed_error() -> DriverError {
        DriverError::ProcessExited(F::CLOSED.into())
    }

    /// The prompt's blocks, the guide in front if it is still to be sent. Returns the guide it carries.
    async fn blocks(&self, message: &UserMessage) -> (Vec<ContentBlock>, Option<String>) {
        blocks_with_guide(&mut *self.guide.lock().await, self.flavor.blocks(message))
    }

    /// The agent never saw the prompt that carried the guide: offer it again with the retry.
    async fn restore_guide(&self, guide: Option<String>) {
        if guide.is_some() {
            *self.guide.lock().await = guide;
        }
    }

    /// Send a command that answers, and wait for its answer.
    async fn request(&self, command: impl FnOnce(oneshot::Sender<Result<()>>) -> SessionCommand) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.commands.send(command(tx)).await.map_err(|_| Self::closed_error())?;
        rx.await.map_err(|_| Self::closed_error())?
    }

    /// A handle with no agent behind it, for tests of what a handle answers by itself.
    #[cfg(test)]
    pub(crate) fn detached(flavor: F) -> Self {
        let (commands, _) = mpsc::channel(1);
        let events = ingress::Ingress::new(ingress::Limits::default());
        let (_finished, closed) = tokio::sync::watch::channel(());
        let shared = Arc::new(Shared::new(events, PermissionMode::Auto, PathBuf::new()));
        let worker = crate::process_tree::SessionTask(tokio::spawn(async {}));
        Self {
            flavor: Arc::new(flavor),
            commands,
            guide: Mutex::new(None),
            shared,
            steers: false,
            pending_steers: Default::default(),
            closed,
            worker,
        }
    }

    #[cfg(test)]
    pub(crate) async fn verify_deny_and_cancel_detached(flavor: F) {
        let handle = Self::detached(flavor);
        let (tx, rx) = oneshot::channel();
        handle.shared.pending.lock().await.insert("acp-deny-1".into(), (Ask::Permission, tx));
        handle.respond_permission("acp-deny-1", &ApprovalDecision::Deny { reason: Some("blocked".into()) }).await.unwrap();
        assert!(matches!(
            rx.await,
            Ok(ApprovalDecision::Deny { reason: Some(reason) }) if reason == "blocked"
        ));
        assert!(handle.respond_permission("acp-deny-1", &ApprovalDecision::AllowOnce).await.is_err());
        let interrupt_result = handle.interrupt().await;
        if F::INTERRUPT_REPORTS_CLOSED {
            assert!(interrupt_result.is_err());
        } else {
            assert!(interrupt_result.is_ok());
        }
        handle.close().await.unwrap();
    }
}

#[async_trait]
impl<F: AcpFlavor> AgentSession for Handle<F> {
    async fn send_message(&self, _message_id: &str, message: &UserMessage) -> Result<()> {
        let (blocks, guide) = self.blocks(message).await;
        // Resolved as the turn is sent: a setting change after this applies to the next turn.
        let idle_limit = self.shared.idle_limit();
        if self.commands.send(SessionCommand::Prompt { blocks, idle_limit }).await.is_err() {
            self.restore_guide(guide).await;
            return Err(Self::closed_error());
        }
        Ok(())
    }

    fn set_acp_idle_limit(&self, limit: AcpIdleLimit) {
        *self.shared.idle_limit.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = limit;
    }

    fn event_ingress(&self) -> Option<crate::EventIngressSnapshot> {
        let snapshot = self.shared.events.snapshot();
        Some(crate::EventIngressSnapshot {
            queued: snapshot.queued,
            queued_bytes: snapshot.queued_bytes,
            accepted: snapshot.accepted,
            coalesced: snapshot.coalesced,
            dropped: snapshot.dropped,
            evicted: snapshot.evicted,
            terminal_overflow: snapshot.terminal_overflow,
        })
    }

    async fn steer(&self, message_id: &str, message: &UserMessage) -> Result<()> {
        if F::INTERJECTS {
            // Only words can join a running turn; a message with an image or a file follows it instead.
            let mut text = String::new();
            for block in self.flavor.blocks(message) {
                let ContentBlock::Text(block) = block else { return Err(DriverError::SteerFallback) };
                text.push_str(&block.text);
            }
            if text.trim().is_empty() || text.trim_start().starts_with('/') {
                return Err(DriverError::SteerFallback);
            }
            let id = message_id.to_owned();
            self.request(|reply| SessionCommand::Interject { id, text, reply }).await?;
            self.pending_steers.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(message_id.to_owned());
            return Ok(());
        }
        if !self.steers {
            return Err(if F::STEER_FALLBACK { DriverError::SteerFallback } else { DriverError::Unsupported(crate::NO_STEERING.into()) });
        }
        let (blocks, guide) = self.blocks(message).await;
        let sent = self.request(|reply| SessionCommand::Steer { blocks, reply }).await;
        if sent.is_err() {
            self.restore_guide(guide).await;
        }
        sent
    }

    fn steer_may_pend(&self) -> bool {
        F::INTERJECTS
    }

    fn take_pending_steer(&self, message_id: &str) -> bool {
        self.pending_steers.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(message_id)
    }

    fn take_settled_steer(&self, message_id: &str) -> Option<crate::SteerOutcome> {
        let mut settled = self.shared.settled_steers.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let at = settled.iter().position(|(id, _)| id == message_id)?;
        settled.remove(at).map(|(_, outcome)| outcome)
    }

    async fn compact(&self) -> Result<()> {
        // A flavor's fixed command wins. A generic agent compacts through the
        // `compact` command it advertised, under that name; one that advertised
        // none (or withdrew it mid-session) stays unsupported.
        let advertised = self.shared.compact_advertised.load(std::sync::atomic::Ordering::Relaxed);
        match F::COMPACT.or(advertised.then_some("/compact")) {
            Some(command) => self.send_message(&uuid::Uuid::now_v7().to_string(), &UserMessage::text(command)).await,
            None => Err(DriverError::Unsupported(crate::NO_COMPACTION.into())),
        }
    }

    async fn interrupt(&self) -> Result<()> {
        match self.commands.send(SessionCommand::Cancel).await {
            Err(_) if F::INTERRUPT_REPORTS_CLOSED => Err(Self::closed_error()),
            _ => Ok(()),
        }
    }

    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()> {
        let modes = self.shared.lock_config().modes.clone();
        let id = self.flavor.session_mode_in(mode, modes.as_ref()).ok_or_else(|| DriverError::Unsupported(F::NO_MODE_SWITCH.into()))?;
        self.request(|reply| SessionCommand::SetMode { mode, id, reply }).await
    }

    async fn set_interaction_mode(&self, mode: InteractionMode) -> Result<()> {
        let modes = self.shared.lock_config().modes.clone();
        let plan_id = self.flavor.native_plan_mode(modes.as_ref());
        let permission = *self.shared.mode.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let by_koko = *self.shared.native_plan_by_koko.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if mode == InteractionMode::Plan {
            // Select the native plan mode when the session advertises one;
            // the Plan turn is recorded either way, so the daemon gate, not
            // `auto_permission`, decides this turn's permission requests.
            if let Some(plan_id) = plan_id
                && !by_koko
            {
                self.request(|reply| SessionCommand::SetMode { mode: permission, id: plan_id, reply }).await?;
                *self.shared.native_plan_by_koko.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
            }
            *self.shared.plan_turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
            return Ok(());
        }
        *self.shared.plan_turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = false;
        // Leaving Plan restores the permission mode only when Koko selected
        // the native plan; one the person selected independently is theirs
        // to keep, and this turn simply stops being a Plan turn.
        if !by_koko {
            return Ok(());
        }
        *self.shared.native_plan_by_koko.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = false;
        let Some(id) = self.flavor.mode_after_plan(permission, modes.as_ref()) else { return Ok(()) };
        self.request(|reply| SessionCommand::SetMode { mode: permission, id, reply }).await
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        if let Some(why) = F::NO_MODEL_SWITCH {
            return Err(DriverError::Unsupported(why.into()));
        }
        if F::CONFIG_AT_NEXT_PROMPT {
            let mut state = self.shared.lock_config();
            state.model = Some(model.to_owned());
            state.stale = true;
            return Ok(());
        }
        self.request(|reply| SessionCommand::SetConfig { id: "model".into(), value: model.into(), reply }).await
    }

    async fn set_effort(&self, effort: &str) -> Result<()> {
        if F::CONFIG_AT_NEXT_PROMPT {
            let mut state = self.shared.lock_config();
            state.effort = Some(effort.to_owned());
            state.stale = true;
            return Ok(());
        }
        let options = self.shared.lock_config().options.clone();
        let id = self.flavor.effort_option(&options).ok_or_else(|| DriverError::Unsupported(F::NO_EFFORT_SWITCH.into()))?;
        self.request(|reply| SessionCommand::SetConfig { id, value: effort.into(), reply }).await
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()> {
        let mut pending = self.shared.pending.lock().await;
        let Some((kind, _)) = pending.get(request_id) else {
            return Err(DriverError::Protocol(format!("no pending approval {request_id}")));
        };
        if matches!(decision, ApprovalDecision::Submit { .. }) && *kind != Ask::Question {
            return Err(DriverError::Unsupported(format!("{} only takes an answer to its own questions", self.flavor.name())));
        }
        let (_, tx) = pending.remove(request_id).expect("checked above");
        let _ = tx.send(decision.clone());
        Ok(())
    }

    fn pid(&self) -> Option<u32> {
        Some(self.shared.pid.load(std::sync::atomic::Ordering::Relaxed)).filter(|pid| *pid != 0)
    }

    async fn close(&self) -> Result<()> {
        let Some(wait) = F::CLOSE_WAIT else {
            let _ = self.commands.send(SessionCommand::Close).await;
            return Ok(());
        };
        let mut closed = self.closed.clone();
        let graceful = async {
            let _ = self.commands.send(SessionCommand::Close).await;
            let _ = closed.changed().await;
        };
        if tokio::time::timeout(wait, graceful).await.is_err() {
            self.worker.0.abort();
            let _ = closed.changed().await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod progress_tests {
    use super::{is_progress, is_replay_activity};
    use agent_client_protocol::schema::v1::SessionUpdate;

    fn update(json: serde_json::Value) -> SessionUpdate {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn only_real_turn_progress_resets_the_idle_clock() {
        for json in [
            serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}),
            serde_json::json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hm"}}),
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Run", "status": "in_progress"}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed"}),
            serde_json::json!({"sessionUpdate": "plan", "entries": []}),
        ] {
            assert!(is_progress(&update(json.clone())), "{json}");
        }
        for json in [
            serde_json::json!({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "hi"}}),
            serde_json::json!({"sessionUpdate": "available_commands_update", "availableCommands": []}),
            serde_json::json!({"sessionUpdate": "current_mode_update", "currentModeId": "default"}),
            serde_json::json!({"sessionUpdate": "config_option_update", "configOptions": []}),
            serde_json::json!({"sessionUpdate": "session_info_update", "title": "x"}),
            serde_json::json!({"sessionUpdate": "usage_update", "used": 10, "size": 100}),
        ] {
            assert!(!is_progress(&update(json.clone())), "{json}");
        }
    }

    #[test]
    fn replay_activity_is_progress_plus_the_replayed_user_chunks() {
        let user = serde_json::json!({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "hi"}});
        assert!(is_replay_activity(&update(user)), "a replayed user chunk is the conversation coming back");
        for json in [
            serde_json::json!({"sessionUpdate": "available_commands_update", "availableCommands": []}),
            serde_json::json!({"sessionUpdate": "current_mode_update", "currentModeId": "default"}),
            serde_json::json!({"sessionUpdate": "config_option_update", "configOptions": []}),
            serde_json::json!({"sessionUpdate": "session_info_update", "title": "x"}),
            serde_json::json!({"sessionUpdate": "usage_update", "used": 10, "size": 100}),
        ] {
            assert!(!is_replay_activity(&update(json.clone())), "housekeeping keeps no wedged load alive: {json}");
        }
    }
}

#[cfg(test)]
mod message_ids_tests {
    use super::{MessageIds, Part};

    #[test]
    fn unnamed_text_open_in_a_code_fence_at_a_tool_call_goes_on_past_it() {
        // T3 Code's `closeTextStreamsForNewTool` keeps the segment while `acpUnnamedTextEndsInsideCode`.
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, None, "Here is the script:\n```bash\necho 'done.'\n", false);
        ids.tool_started();
        assert_eq!(ids.chunk(Part::Text, None, "```\n", false).0, first, "the fence stays one message");
        ids.tool_started();
        assert_ne!(ids.chunk(Part::Text, None, "Next.", false).0, first, "a closed fence ends the run at the next tool");
        assert!(!ids.take_split(), "an unnamed run ends without a boundary, as before");
    }

    #[test]
    fn open_reasoning_code_keeps_the_shared_run_and_closed_text_alone_does_not_end_it() {
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Thinking, None, "Try `ls", false);
        ids.chunk(Part::Text, None, "Checking.", false);
        ids.tool_started();
        assert_eq!(ids.chunk(Part::Text, None, " Done.", false).0, first, "T3 Code keeps the reasoning open; the run holds both");
    }

    #[test]
    fn v1_consecutive_named_text_messages_without_a_tool_stay_in_one_message() {
        let mut ids = MessageIds::default();
        let (first, d1) = ids.chunk(Part::Text, Some("step-76"), "Inspected production.", true);
        assert_eq!(d1, "Inspected production.");
        assert!(!ids.take_split());

        // Second step already starts with "\n\n" (as agy acp emits after a background wakeup).
        let (second, d2) = ids.chunk(Part::Text, Some("step-78"), "\n\nBackground check finished.", true);
        assert_eq!(second, first);
        assert_eq!(d2, "\n\nBackground check finished.");
        assert!(!ids.take_split());

        // Second step without a leading newline gets a paragraph break once, not on later chunks.
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, Some("step-1"), "First part.", true);
        let (cont_id, cont_d1) = ids.chunk(Part::Text, Some("step-2"), "Second part", true);
        let (cont_id2, cont_d2) = ids.chunk(Part::Text, Some("step-2"), " continues.", true);
        assert_eq!(cont_id, first);
        assert_eq!(cont_id2, first);
        assert_eq!(cont_d1, "\n\nSecond part");
        assert_eq!(cont_d2, " continues.");
        assert!(!ids.take_split());
    }

    #[test]
    fn v1_named_text_followed_by_thinking_and_text_without_a_tool_stays_in_one_message() {
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, Some("step-1"), "First part.", true);
        let (think_id, think_d) = ids.chunk(Part::Thinking, Some("step-2"), "Processing wakeup.", true);
        let (text_id, text_d) = ids.chunk(Part::Text, Some("step-2"), "Second part.", true);
        assert_eq!(think_id, first);
        assert_eq!(text_id, first);
        assert_eq!(think_d, "Processing wakeup.");
        assert_eq!(text_d, "\n\nSecond part.");
        assert!(!ids.take_split());
    }

    #[test]
    fn v1_named_messages_split_when_a_tool_call_intervenes() {
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, Some("step-1"), "Checking files.", true);
        ids.tool_started();
        let (second, d2) = ids.chunk(Part::Text, Some("step-2"), "Found it.", true);
        assert_ne!(second, first);
        assert_eq!(d2, "Found it.");
        assert!(ids.take_split());

        // Thinking first after a tool call also splits.
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, Some("step-1"), "Checking files.", true);
        ids.tool_started();
        let (think_id, _) = ids.chunk(Part::Thinking, Some("step-2"), "Analyzing output.", true);
        assert_ne!(think_id, first);
        assert!(ids.take_split());
        let (text_id, _) = ids.chunk(Part::Text, Some("step-2"), "Found it.", true);
        assert_eq!(text_id, think_id);
        assert!(!ids.take_split());
    }

    #[test]
    fn v2_different_named_messages_still_split_without_a_tool() {
        // Applies to both default ACP V1 (`MERGE_CONSECUTIVE_V1_MESSAGES = false`) and ACP V2.
        let mut ids = MessageIds::default();
        let (first, _) = ids.chunk(Part::Text, Some("m1"), "First.", false);
        let (second, d2) = ids.chunk(Part::Text, Some("m2"), "Second.", false);
        assert_ne!(second, first);
        assert_eq!(d2, "Second.");
        assert!(ids.take_split());
    }
}
