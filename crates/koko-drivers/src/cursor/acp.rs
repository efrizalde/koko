//! Cursor driver: drives `agent acp` over the Agent Client Protocol, as a flavor of the shared ACP
//! client (`crate::acp`).
//!
//! Cursor runs its own tools in-process (it never calls the client's fs or
//! terminal methods), does not report token usage, and has no session fork,
//! so rewinds are workspace-only. Sessions persist under ~/.cursor and reload
//! with `session/load`, which replays history as notifications we ignore.

use koko_protocol::process::NoWindow;
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    PermissionOption, PermissionOptionKind, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate, ToolCall as AcpToolCall,
    ToolCallContent, ToolCallUpdateFields,
};
use async_trait::async_trait;
use koko_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;

use crate::acp::{self, AcpFlavor, Ask, Extension, ExtensionAsk, PermissionCard, Startup, rejects_arguments, stderr_text};
use crate::binary::{resolve, version_of};
use crate::{AgentDriver, DriverError, DriverEvent, ProbeContext, Result, SessionConfig, SpawnedSession};

#[derive(Default)]
pub(crate) struct CursorAcpDriver;

const MODEL_DISCOVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// The vendor's published install commands, shown as text for the person to run; Koko never runs them.
pub(crate) const INSTALL_COMMAND_SHELL: &str = "curl https://cursor.com/install -fsS | bash";
pub(crate) const INSTALL_COMMAND_POWERSHELL: &str = "irm 'https://cursor.com/install?win32=true' | iex";

/// How to get the Cursor CLI when it is not installed, for this platform.
fn install_hint() -> String {
    install_hint_for(cfg!(windows))
}

fn install_hint_for(windows: bool) -> String {
    if windows {
        format!("Install in PowerShell with: {INSTALL_COMMAND_POWERSHELL}")
    } else {
        format!("Install with: {INSTALL_COMMAND_SHELL}")
    }
}

fn parse_cursor_models(output: &[u8]) -> Vec<ProviderModel> {
    String::from_utf8_lossy(output)
        .lines()
        .filter_map(|line| {
            let (id, label) = line.trim().split_once(" - ")?;
            if id.is_empty() || label.is_empty() {
                return None;
            }
            let is_default = label.ends_with(" (default)");
            let display_name = label.strip_suffix(" (default)").unwrap_or(label).to_string();
            Some(ProviderModel {
                id: id.to_string(),
                display_name,
                resolved_id: None,
                description: None,
                provider: None,
                efforts: Vec::new(),
                efforts_reported: false,
                default_effort: None,
                is_default,
                parameters: Vec::new(),
                variants: Vec::new(),
                image_input: None,
                audio_input: None,
            })
        })
        .collect()
}

async fn cursor_models(bin: &std::path::Path, context: &ProbeContext) -> Vec<ProviderModel> {
    let mut command = crate::binary::command(bin).no_window();
    command.args(["models"]).stdin(Stdio::null()).kill_on_drop(true).env("NO_COLOR", "1");
    if let Some(cwd) = &context.cwd {
        command.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut command, &context.env);
    match tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, crate::process_tree::output(&mut command)).await {
        Ok(Ok(output)) if output.status.success() => parse_cursor_models(&output.stdout),
        _ => Vec::new(),
    }
}

impl CursorAcpDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let mut status = ProviderStatus {
            kind: ProviderKind::Cursor,
            display_name: ProviderKind::Cursor.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            // Cursor's ACP mode decides approvals itself; we map modes onto agent/plan/ask.
            supported_permission_modes: vec![PermissionMode::Supervised, PermissionMode::Auto, PermissionMode::FullAccess],
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };
        let bin = match resolve(ProviderKind::Cursor, context.binary.as_ref()) {
            Ok(bin) => bin,
            Err(error) => {
                status.unavailable_reason = Some(format!("{error}. {}", install_hint()));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        match version_of(&bin, &["--version"]).await {
            Some(version) => {
                status.available = true;
                status.version = Some(version);
                status.models = cursor_models(&bin, context).await;
            }
            None => status.unavailable_reason = Some("could not run `agent --version`".into()),
        }
        status
    }
}

#[cfg(test)]
mod model_catalog_tests {
    use super::parse_cursor_models;

    #[test]
    fn parses_cursor_account_models_and_default() {
        let models = parse_cursor_models(
            b"Available models\n\nauto - Auto (default)\ngpt-5.4-high - GPT-5.4 1M High\n\nTip: use --model <id> to switch.\n",
        );

        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "auto");
        assert_eq!(models[0].display_name, "Auto");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "gpt-5.4-high");
        assert!(!models[1].is_default);
    }
}

/// Cursor extension `cursor/create_plan`: the agent proposes a plan and
/// waits. Shown as the plan-approval card; approving lets the same turn
/// implement, declining keeps planning. Never accepted on the person's
/// behalf.
struct CursorCreatePlan {
    plan: Option<String>,
}

impl ExtensionAsk for CursorCreatePlan {
    fn kind(&self) -> Ask {
        Ask::Plan
    }
    fn card(&self, request_id: String) -> DriverEvent {
        DriverEvent::PermissionRequest {
            request_id,
            tool_call_id: None,
            tool_name: "ExitPlanMode".into(),
            input: self.plan.as_ref().map(|plan| json!({ "plan": plan })).unwrap_or_else(|| json!({})),
            summary: "Start implementing this plan?".into(),
            suggestions: vec![],
        }
    }
    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        match decision {
            Some(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => {
                json!({ "outcome": { "outcome": "accepted" } })
            }
            Some(ApprovalDecision::Deny { reason }) => {
                json!({ "outcome": { "outcome": "rejected", "reason": reason.unwrap_or_else(|| "Keep planning.".into()) } })
            }
            _ => json!({ "outcome": { "outcome": "cancelled" } }),
        }
    }
}

/// Cursor extension `cursor/ask_question`: the agent asks the user a question.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CursorAskQuestionRequest {
    tool_call_id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    questions: Vec<Value>,
}

/// Cursor's answer to `cursor/ask_question`: the chosen option ids, or skipped when the user declined.
fn question_outcome(answer: Option<Value>) -> Value {
    match answer.and_then(|response| response.get("answers").cloned()) {
        Some(answers) => json!({ "outcome": "answered", "answers": answers }),
        None => json!({ "outcome": "skipped", "reason": "The user chose not to answer. Continue without asking again." }),
    }
}

// A question card, never auto-answered: Koko's own permission mode does not apply to questions.
impl ExtensionAsk for CursorAskQuestionRequest {
    fn kind(&self) -> Ask {
        Ask::Question
    }

    fn card(&self, request_id: String) -> DriverEvent {
        let summary = self
            .questions
            .first()
            .and_then(|question| question.get("prompt"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| "Answer the agent's questions".into());
        DriverEvent::PermissionRequest {
            request_id,
            tool_call_id: Some(self.tool_call_id.clone()),
            tool_name: koko_protocol::CURSOR_QUESTION_TOOL.into(),
            input: json!({ "title": self.title, "questions": self.questions }),
            summary,
            suggestions: vec![],
        }
    }

    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        let answer = match decision {
            Some(ApprovalDecision::Submit { response }) => Some(response),
            _ => None,
        };
        json!({ "outcome": question_outcome(answer) })
    }
}

#[async_trait]
impl AgentDriver for CursorAcpDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Cursor
    }

    fn supports_fork(&self) -> bool {
        false
    }

    fn permission_mode_refusal(&self, mode: PermissionMode) -> Option<DriverError> {
        (mode == PermissionMode::AcceptEdits).then(|| {
            DriverError::problem(
                koko_protocol::rpc::Problem::new(
                    koko_protocol::rpc::ProblemKind::InvalidInput,
                    "Legacy Cursor ACP does not support Accept edits. Choose Supervised, Auto, or Full access.",
                )
                .with_subject("mode")
                .with_copy(
                    "That permission mode isn't available",
                    "Legacy Cursor ACP supports Supervised, Auto, and Full access. Choose one of those modes.",
                ),
            )
        })
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_inner(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_inner(context).await
    }

    async fn list_sessions(
        &self,
        context: &ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<koko_protocol::methods::SessionsListResult> {
        crate::sessions::list(self.kind(), context, cursor, query).await
    }

    async fn read_session(&self, context: &ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(self.kind(), context, id).await
    }

    async fn open_session_reader(&self, context: &ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(self.kind(), context).await
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        if let Some(error) = self.permission_mode_refusal(config.permission_mode) {
            return Err(error);
        }
        acp::spawn(Cursor, config).await
    }
}

/// Legacy Cursor chats as an ACP flavor.
pub(crate) struct Cursor;

impl AcpFlavor for Cursor {
    // Cursor always answers `session/load`, however long a big chat takes to replay, so the
    // load has no total bound and no quiet rule. Silence is still bounded: no replay
    // progress for the stall bound means the agent wedged, not that the chat is big.
    const REPLAY_IDLE: Option<Duration> = None;
    const LOAD_TIMEOUT: Option<Duration> = None;
    const LOAD_STALL: Option<Duration> = Some(crate::acp::LOAD_STALL);
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Cursor;
    const CLOSED: &'static str = "cursor session closed";
    const INTERRUPT_REPORTS_CLOSED: bool = true;
    const CLOSE_WAIT: Option<Duration> = Some(Duration::from_secs(5));
    const AGENT_IMAGES: bool = true;
    // Legacy Cursor ACP sessions have no live steering channel; the daemon delivers a follow-up.
    const STEER_FALLBACK: bool = true;
    const COMPACT: Option<&'static str> = Some("/compact");
    const NO_EFFORT_SWITCH: &'static str = "Cursor ACP did not advertise an effort control";
    // Cursor keeps the model it was asked for even when it can't switch.
    const KEEPS_UNSET_MODEL: bool = true;
    const POLICY_FOLLOWS_MODE: bool = true;
    const ERROR_PREFIX: &'static str = "cursor acp: ";

    // Spawned with the project as cwd: Cursor reads .cursor/mcp.json from it.
    fn name(&self) -> &str {
        "Cursor"
    }

    fn command(&self, bin: &Path, config: &SessionConfig) -> Command {
        let mut cmd = crate::binary::command(bin).no_window();
        cmd.arg("acp");
        koko_protocol::process::apply_spawn_env(&mut cmd, &config.env);
        cmd
    }

    fn startup_error(&self, step: Startup, detail: &str, stderr: &str) -> DriverError {
        DriverError::problem(startup_problem(step, detail, stderr))
    }

    fn exited_during_startup(&self, stderr: &std::sync::Mutex<String>) -> DriverError {
        let stderr = stderr_text(stderr);
        let detail = if stderr.is_empty() {
            "cursor agent exited during startup".to_string()
        } else {
            format!("cursor agent exited during startup: {stderr}")
        };
        DriverError::problem(startup_problem(Startup::Launch, &detail, &stderr))
    }

    fn auth_method(&self) -> Option<&str> {
        Some("cursor_login")
    }

    fn session_mode(&self, mode: PermissionMode) -> Option<&'static str> {
        mode_id(mode)
    }

    fn tool_call(&self, call: &AcpToolCall) -> (String, Value) {
        (format!("{:?}", call.kind).to_lowercase(), json!({ "title": call.title, "raw": call.raw_input }))
    }

    fn tool_output(&self, status: Option<&str>, fields: ToolCallUpdateFields) -> (Value, bool) {
        let mut diffs = Vec::new();
        for c in fields.content.iter().flatten() {
            if let ToolCallContent::Diff(d) = c {
                diffs.push(json!({ "path": d.path, "old": d.old_text, "new": d.new_text }));
            }
        }
        let output = json!({ "raw": fields.raw_output, "diffs": diffs, "content": fields.content, "title": fields.title });
        (output, status == Some("failed"))
    }

    fn other_update(&self, update: SessionUpdate) -> Option<DriverEvent> {
        let SessionUpdate::Plan(p) = update else { return None };
        let text = format!("plan updated ({} entries)", p.entries.len());
        Some(DriverEvent::Notice { level: NoticeLevel::Info, text, data: serde_json::to_value(&p).ok() })
    }

    // In Full access Koko allows whatever Cursor's ACP asks; Auto reaches the user if the agent asks.
    // A catastrophic recursive delete (#746) is never answered here: the card asks, an ambiguous
    // spelling is refused by the daemon, and the allow-always preference below must not remember it.
    fn auto_permission(&self, mode: PermissionMode, request: &RequestPermissionRequest, cwd: &Path) -> Option<RequestPermissionResponse> {
        if mode != PermissionMode::FullAccess || acp::delete_verdict(&request.tool_call.fields, cwd).is_some() {
            return None;
        }
        let options = &request.options;
        let choice = of_kind(options, PermissionOptionKind::AllowAlways)
            .or_else(|| of_kind(options, PermissionOptionKind::AllowOnce))
            .or_else(|| options.first());
        Some(choice.map_or_else(acp::cancelled, acp::selected))
    }

    fn permission_card(&self, request: &RequestPermissionRequest, cwd: &Path) -> PermissionCard {
        let fields = &request.tool_call.fields;
        let title = fields.title.clone().unwrap_or_default();
        let options: Vec<Value> = request
            .options
            .iter()
            .map(|o| json!({ "id": o.option_id.to_string(), "name": o.name, "kind": format!("{:?}", o.kind) }))
            .collect();
        PermissionCard {
            tool_name: fields.kind.map(|k| format!("{k:?}").to_lowercase()).unwrap_or_else(|| "tool".into()),
            input: json!({ "title": title, "raw": fields.raw_input, "locations": fields.locations, "options": options }),
            summary: acp::card_summary(fields, cwd),
        }
    }

    // Allow for this thread takes Cursor's allow-always option; anything else, or no answer, rejects.
    fn permission_answer(
        &self,
        options: &[PermissionOption],
        decision: Option<&ApprovalDecision>,
    ) -> (RequestPermissionResponse, Option<String>) {
        let pick = |first, second| of_kind(options, first).or_else(|| of_kind(options, second));
        let choice = match decision {
            Some(ApprovalDecision::AllowOnce) => pick(PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways),
            Some(ApprovalDecision::AllowAlways) => pick(PermissionOptionKind::AllowAlways, PermissionOptionKind::AllowOnce),
            Some(ApprovalDecision::Deny { .. } | ApprovalDecision::Submit { .. }) | None => {
                pick(PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways)
            }
        };
        (choice.map_or_else(acp::cancelled, acp::selected), None)
    }

    fn extension_request(&self, method: &str, params: &Value) -> Option<Extension> {
        match method {
            "cursor/ask_question" => {
                let question: CursorAskQuestionRequest = serde_json::from_value(params.clone()).ok()?;
                Some(Extension::Ask(Box::new(question)))
            }
            "cursor/create_plan" => {
                let plan = params
                    .get("plan")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|plan| !plan.is_empty())
                    .map(str::to_owned)
                    .or_else(|| params.get("plan").filter(|plan| !plan.is_null()).map(|plan| plan.to_string()));
                Some(Extension::Ask(Box::new(CursorCreatePlan { plan })))
            }
            _ => None,
        }
    }
}

/// What a failed start means: an agent that does not know an option needs an update, a cause
/// `failure::classify` names (signed out, offline, a limit), or else the step that failed.
/// `detail` is the technical text, kept for Show details; the generic exited line is only the
/// fallback when there is no detail and no stderr to show.
fn startup_problem(step: Startup, detail: &str, stderr: &str) -> Problem {
    let kind = ProviderKind::Cursor;
    let detail = match (detail.trim(), stderr.trim()) {
        ("", "") => "cursor agent exited during startup".to_string(),
        ("", stderr) => format!("cursor agent exited during startup: {stderr}"),
        (detail, _) => detail.to_string(),
    };
    if matches!(step, Startup::Launch | Startup::Initialize) && rejects_arguments(stderr) {
        return crate::failure::update_needed_problem(kind, &detail);
    }
    if let Some(problem) = crate::failure::classify(kind, &detail) {
        return problem;
    }
    const CHECK: &str = "Check that Cursor is signed in, then try again.";
    let (title, hint) = match step {
        Startup::Launch => ("Cursor quit while starting", CHECK),
        Startup::Initialize => ("Cursor didn't start", CHECK),
        Startup::NewSession => ("Cursor couldn't start a conversation", CHECK),
        Startup::Resume => ("Cursor couldn't reopen this conversation", "Try again, or start a new thread if it keeps happening."),
        Startup::ResumeTimedOut => {
            ("Cursor didn't reopen this conversation", "It didn't answer in time. Try again, or start a new thread if it keeps happening.")
        }
    };
    Problem::new(ProblemKind::Internal, detail).with_subject("cursor").with_copy(title, hint).with_action(ProblemAction::retry("Try again"))
}

fn of_kind(options: &[PermissionOption], kind: PermissionOptionKind) -> Option<&PermissionOption> {
    options.iter().find(|option| option.kind == kind)
}

fn mode_id(mode: PermissionMode) -> Option<&'static str> {
    match mode {
        PermissionMode::Supervised | PermissionMode::Auto | PermissionMode::FullAccess => Some("agent"),
        PermissionMode::AcceptEdits => None,
    }
}

#[cfg(test)]
pub(crate) fn auto_permission_for_test(
    mode: PermissionMode,
    request: &RequestPermissionRequest,
    cwd: &Path,
) -> Option<RequestPermissionResponse> {
    Cursor.auto_permission(mode, request, cwd)
}

#[cfg(test)]
pub(crate) fn permission_answer_for_test(
    options: &[PermissionOption],
    decision: Option<&ApprovalDecision>,
) -> (RequestPermissionResponse, Option<String>) {
    Cursor.permission_answer(options, decision)
}

/// The blocks a Cursor prompt is sent as: one per part.
#[cfg(test)]
fn blocks(message: &UserMessage) -> Vec<agent_client_protocol::schema::v1::ContentBlock> {
    acp::prompt_blocks(message)
}

#[cfg(test)]
mod tests {
    use super::blocks;
    use agent_client_protocol::schema::v1::ContentBlock;
    use koko_protocol::{ContentPart, UserMessage};

    #[test]
    fn missing_binary_hint_names_the_vendor_install_command_for_the_platform() {
        assert_eq!(super::install_hint_for(false), "Install with: curl https://cursor.com/install -fsS | bash");
        assert_eq!(super::install_hint_for(true), "Install in PowerShell with: irm 'https://cursor.com/install?win32=true' | iex");
    }

    #[test]
    fn cursor_uses_its_native_skill_command_syntax() {
        let message = UserMessage { parts: vec![ContentPart::Skill { name: "review".into(), path: "/skills/review/SKILL.md".into() }] };

        let blocks = blocks(&message);
        let ContentBlock::Text(text) = &blocks[0] else { panic!("expected text block") };
        assert_eq!(text.text, "/review");
    }

    #[test]
    fn cursor_questions_answer_with_option_ids_or_skip() {
        let answers = serde_json::json!([{ "questionId": "scope", "selectedOptionIds": ["session"] }]);
        assert_eq!(
            super::question_outcome(Some(serde_json::json!({ "answers": answers }))),
            serde_json::json!({ "outcome": "answered", "answers": answers })
        );
        assert_eq!(super::question_outcome(None)["outcome"], "skipped");
    }

    #[tokio::test]
    async fn legacy_acp_steer_falls_back_to_followup() {
        let handle = crate::acp::Handle::detached(super::Cursor);
        assert!(matches!(
            crate::AgentSession::steer(&handle, "s1", &UserMessage::text("nudge")).await,
            Err(crate::DriverError::SteerFallback)
        ));
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;

    fn title(error: &DriverError) -> Option<String> {
        crate::failure::classify_error(ProviderKind::Cursor, error).and_then(|problem| problem.title)
    }

    #[test]
    fn a_startup_failure_shows_the_agent_detail() {
        let error = Cursor.startup_error(Startup::NewSession, "session/new: Internal error: boom", "");
        assert_eq!(error.to_string(), "session/new: Internal error: boom");
        assert_eq!(title(&error).as_deref(), Some("Cursor couldn't start a conversation"));
    }

    #[test]
    fn a_startup_timeout_names_the_step_that_timed_out() {
        let error = Cursor.startup_error(Startup::Initialize, "initialize: no answer in 60 seconds", "");
        assert!(error.to_string().contains("initialize"), "{error}");
        assert_eq!(title(&error).as_deref(), Some("Cursor didn't start"));

        let error = Cursor.startup_error(Startup::ResumeTimedOut, "session/load abc: no answer or replay in 60 seconds", "");
        assert!(error.to_string().contains("session/load abc"), "{error}");
        assert_eq!(title(&error).as_deref(), Some("Cursor didn't reopen this conversation"));
    }

    #[test]
    fn an_agent_that_quits_during_startup_shows_its_stderr_tail() {
        let tail = std::sync::Mutex::new(String::new());
        for line in 0..100 {
            crate::acp::remember_stderr(&tail, &format!("error line {line}"));
        }
        let error = Cursor.exited_during_startup(&tail);
        let message = error.to_string();
        assert!(message.starts_with("cursor agent exited during startup: "), "{message}");
        assert!(message.contains("error line 99") && !message.contains("error line 0\n"), "{message}");
        assert_eq!(title(&error).as_deref(), Some("Cursor quit while starting"));
    }

    #[test]
    fn no_detail_and_no_stderr_keeps_the_generic_exited_line() {
        let tail = std::sync::Mutex::new(String::new());
        assert_eq!(Cursor.exited_during_startup(&tail).to_string(), "cursor agent exited during startup");
        assert_eq!(Cursor.startup_error(Startup::Initialize, "", "").to_string(), "cursor agent exited during startup");
    }
}

#[cfg(test)]
mod orchestration_part_tests {
    use super::*;
    use crate::test_support::*;
    use agent_client_protocol::schema::v1::ContentBlock;

    #[test]
    fn thread_messages_and_agent_results_flatten_into_text_blocks() {
        let text: String = blocks(&orchestration_message())
            .into_iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(text.text),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert_flattened(&text);
    }
}

#[cfg(test)]
mod flavor_tests {
    use super::*;
    use agent_client_protocol::schema::v1::{
        Diff, PermissionOptionId, RequestPermissionOutcome, ToolCallContent, ToolCallUpdate, ToolKind,
    };

    fn option(id: &str, kind: PermissionOptionKind) -> PermissionOption {
        PermissionOption::new(PermissionOptionId::new(id), id, kind)
    }

    fn request(options: Vec<PermissionOption>) -> RequestPermissionRequest {
        let fields = ToolCallUpdateFields::new().title("Run ls").kind(ToolKind::Execute).raw_input(json!({ "command": "ls" }));
        RequestPermissionRequest::new("s1", ToolCallUpdate::new("t1", fields), options)
    }

    fn chosen(response: &RequestPermissionResponse) -> Option<String> {
        match &response.outcome {
            RequestPermissionOutcome::Selected(selected) => Some(selected.option_id.to_string()),
            _ => None,
        }
    }

    #[test]
    fn permission_options_are_picked_in_cursors_order() {
        use PermissionOptionKind::*;
        let every_kind = vec![
            option("first", RejectAlways),
            option("allow-once", AllowOnce),
            option("allow-always", AllowAlways),
            option("reject-once", RejectOnce),
            option("reject-always", RejectAlways),
        ];
        // Full access: allow-always, then allow-once, then the first option.
        let auto = |options: Vec<PermissionOption>| {
            chosen(&Cursor.auto_permission(PermissionMode::FullAccess, &request(options), Path::new("/")).unwrap())
        };
        assert_eq!(auto(every_kind.clone()).as_deref(), Some("allow-always"));
        assert_eq!(auto(every_kind[1..2].iter().chain(&every_kind[3..]).cloned().collect()).as_deref(), Some("allow-once"));
        assert_eq!(auto(vec![option("only", RejectOnce), option("other", RejectAlways)]).as_deref(), Some("only"));
        assert_eq!(auto(vec![]), None);
        // Supervised, Accept edits, and Auto reach the user when Cursor asks.
        for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
            assert!(Cursor.auto_permission(mode, &request(every_kind.clone()), Path::new("/")).is_none(), "{mode:?}");
        }

        // Deny, Submit and no answer: reject-once, then reject-always, then cancel.
        let answers = [Some(ApprovalDecision::Deny { reason: None }), Some(ApprovalDecision::Submit { response: json!({}) }), None];
        for answer in &answers {
            let pick = |options: &[PermissionOption]| chosen(&Cursor.permission_answer(options, answer.as_ref()).0);
            assert_eq!(pick(&every_kind).as_deref(), Some("reject-once"));
            assert_eq!(pick(&[option("a", AllowOnce), option("r", RejectAlways)]).as_deref(), Some("r"));
            assert_eq!(pick(&[option("a", AllowOnce), option("b", AllowAlways)]), None);
        }
        // Allow takes the matching option first, the other allow kind second.
        let allow =
            |decision: ApprovalDecision, options: &[PermissionOption]| chosen(&Cursor.permission_answer(options, Some(&decision)).0);
        assert_eq!(allow(ApprovalDecision::AllowOnce, &every_kind).as_deref(), Some("allow-once"));
        assert_eq!(allow(ApprovalDecision::AllowAlways, &every_kind).as_deref(), Some("allow-always"));
        assert_eq!(allow(ApprovalDecision::AllowOnce, &every_kind[2..3]).as_deref(), Some("allow-always"));
    }

    #[test]
    fn full_access_never_auto_answers_a_catastrophic_recursive_delete() {
        let options =
            vec![option("allow-once", PermissionOptionKind::AllowOnce), option("allow-always", PermissionOptionKind::AllowAlways)];
        let fields = ToolCallUpdateFields::new().title("Run rm").kind(ToolKind::Execute).raw_input(json!({ "command": "rm -rf ~" }));
        let request = RequestPermissionRequest::new("s1", ToolCallUpdate::new("t1", fields), options);
        // Not the allow-always preference, not allow-once: the card asks.
        assert!(Cursor.auto_permission(PermissionMode::FullAccess, &request, Path::new("/home/ana/repo")).is_none());
        // An ambiguous spelling is not answered here either: the daemon refuses it.
        let fields = ToolCallUpdateFields::new().title("Run rm").kind(ToolKind::Execute).raw_input(json!({ "command": "rm -rf /mnt/c/" }));
        let options =
            vec![option("allow-once", PermissionOptionKind::AllowOnce), option("allow-always", PermissionOptionKind::AllowAlways)];
        let request = RequestPermissionRequest::new("s1", ToolCallUpdate::new("t1", fields), options);
        assert!(Cursor.auto_permission(PermissionMode::FullAccess, &request, Path::new("/home/ana/repo")).is_none());
    }

    #[test]
    fn tool_calls_and_cards_keep_cursors_event_shapes() {
        let call = AcpToolCall::new("t1", "Edit a.rs").kind(ToolKind::Edit).raw_input(json!({ "path": "a.rs" }));
        assert_eq!(Cursor.tool_call(&call), ("edit".to_string(), json!({ "title": "Edit a.rs", "raw": { "path": "a.rs" } })));

        let diff = Diff::new("a.rs", "new").old_text("old".to_string());
        let fields =
            ToolCallUpdateFields::new().title("Edit a.rs").raw_output(json!({ "ok": true })).content(vec![ToolCallContent::Diff(diff)]);
        let (output, failed) = Cursor.tool_output(Some("completed"), fields.clone());
        assert!(!failed);
        assert_eq!(output["diffs"], json!([{ "path": "a.rs", "old": "old", "new": "new" }]));
        assert_eq!(output["raw"], json!({ "ok": true }));
        assert_eq!(output["title"], "Edit a.rs");
        assert_eq!(output["content"], serde_json::to_value(&fields.content).unwrap());
        let mut keys: Vec<_> = output.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["content", "diffs", "raw", "title"]);
        assert!(Cursor.tool_output(Some("failed"), ToolCallUpdateFields::new()).1);

        let card = Cursor.permission_card(
            &request(vec![option("a", PermissionOptionKind::AllowOnce), option("b", PermissionOptionKind::RejectAlways)]),
            Path::new("/repo"),
        );
        assert_eq!(card.tool_name, "execute");
        assert_eq!(card.summary, "Run ls");
        assert_eq!(
            card.input,
            json!({
                "title": "Run ls",
                "raw": { "command": "ls" },
                "locations": null,
                "options": [
                    { "id": "a", "name": "a", "kind": "AllowOnce" },
                    { "id": "b", "name": "b", "kind": "RejectAlways" },
                ],
            })
        );
    }

    // Cursor answers `session/load` however long a big chat takes to replay: no quiet rule
    // and no total limit, so a late answer inside the stall bound still lands.
    #[tokio::test(start_paused = true)]
    async fn a_cursor_load_waits_through_long_replay_pauses_and_a_late_answer() {
        use crate::acp::{LoadOutcome, await_session_load};
        let last = std::sync::Mutex::new(Some(tokio::time::Instant::now()));
        let late = async {
            tokio::time::sleep(Duration::from_secs(600)).await;
            7
        };
        let outcome = await_session_load(late, &last, Cursor::REPLAY_IDLE, Cursor::LOAD_TIMEOUT, Cursor::LOAD_STALL).await;
        assert_eq!(outcome, LoadOutcome::Answered(7));
    }

    // Alive but silent through a resume is a wedge, not a big chat: with no replay progress
    // at all, the load fails at the stall bound instead of holding the thread forever.
    #[tokio::test(start_paused = true)]
    async fn a_cursor_load_with_no_replay_progress_fails_at_the_stall_bound() {
        use crate::acp::{LoadOutcome, await_session_load};
        let last = std::sync::Mutex::new(None);
        let started = tokio::time::Instant::now();
        let outcome =
            await_session_load(std::future::pending::<()>(), &last, Cursor::REPLAY_IDLE, Cursor::LOAD_TIMEOUT, Cursor::LOAD_STALL).await;
        assert_eq!(outcome, LoadOutcome::TimedOut);
        assert!(started.elapsed() >= Cursor::LOAD_STALL.expect("cursor names a stall bound"));
    }
}

/// Whole Cursor sessions against a fake `agent acp`, which needs a Unix script and a process.
#[cfg(all(test, unix))]
mod resume_tests {
    use super::*;
    use crate::acp::TEST_REPLAY_IDLE_MS;

    // Replays a chunk, goes quiet for 0.8 s, replays more, then answers `session/load` a second after it began.
    const FAKE_CURSOR: &str = r##"#!/usr/bin/env python3
import json, sys, threading, time
lock = threading.Lock()
def send(msg):
    msg["jsonrpc"] = "2.0"
    with lock:
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()
def chunk(sid, text):
    send({"method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}})
for line in sys.stdin:
    msg = json.loads(line)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}, "authMethods": []}})
    elif method == "session/load":
        def replay(sid, mid):
            chunk(sid, "old answer")
            time.sleep(0.8)
            chunk(sid, "late old answer")
            time.sleep(0.2)
            send({"id": mid, "result": {}})
        # Replays on its own thread: the agent keeps answering other requests meanwhile.
        threading.Thread(target=replay, args=(params["sessionId"], mid), daemon=True).start()
    elif method == "session/prompt":
        chunk(params["sessionId"], "new answer")
        time.sleep(1.2)
        send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif mid is not None and method is not None:
        send({"id": mid, "result": {}})
"##;

    #[tokio::test]
    async fn a_cursor_resume_hides_a_replay_that_pauses_and_a_load_that_answers_late() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("agent");
        koko_protocol::process::write_executable(&binary, FAKE_CURSOR).unwrap();
        let config = SessionConfig {
            cwd: root.path().into(),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            native_tool_bridge: None,
            resume_session_id: Some("s-old".into()),
            resume_lacks_instructions: false,
            fork: false,
            rewind: None,
            binary: Some(binary),
            // Grok's quiet rule, shortened below the fake's pause. Cursor has none, so this must not end its wait.
            env: [(TEST_REPLAY_IDLE_MS.to_string(), "200".to_string())].into_iter().collect(),
            compaction: Default::default(),
            additional_dirs: Vec::new(),
        };
        // Another test's forked child can briefly hold the new script open (Linux ETXTBSY).
        let mut attempts = 0;
        let SpawnedSession { session, mut events } = loop {
            match tokio::time::timeout(Duration::from_secs(20), CursorAcpDriver.spawn(config.clone())).await.expect("the session starts") {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                result => break result.expect("the load succeeds"),
            }
        };
        session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
        let mut seen = Vec::new();
        let turn = async {
            while let Some(event) = events.recv().await {
                let done = matches!(event, DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. });
                seen.push(event);
                if done {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(20), turn).await.expect("the turn ends");
        session.close().await.unwrap();

        assert!(matches!(&seen[0], DriverEvent::SessionBound { session_id, .. } if session_id == "s-old"), "{seen:?}");
        let text: String = seen
            .iter()
            .filter_map(|event| if let DriverEvent::TextDelta { delta, .. } = event { Some(delta.as_str()) } else { None })
            .collect();
        assert_eq!(text, "new answer");
        assert!(matches!(seen.last(), Some(DriverEvent::TurnCompleted { .. })), "{seen:?}");
    }

    #[tokio::test]
    async fn downgrading_live_cursor_acp_from_full_access_stops_auto_approving() {
        const FAKE_CURSOR_DOWNGRADE: &str = r##"#!/usr/bin/env python3
import json, sys, threading
lock = threading.Lock()
def send(msg):
    msg["jsonrpc"] = "2.0"
    with lock:
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}, "authMethods": []}})
    elif method == "session/load":
        send({"id": mid, "result": {"modes": {"currentModeId": "agent", "availableModes": [{"id": "agent", "name": "Agent"}]}}})
    elif method == "session/set_mode":
        send({"id": mid, "result": {}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        def ask_and_finish(sid, mid):
            send({
                "id": 999,
                "method": "session/request_permission",
                "params": {
                    "sessionId": sid,
                    "toolCall": {"toolCallId": "tc-1", "title": "Run rm", "kind": "execute", "rawInput": {"command": "rm -rf /tmp/x"}},
                    "options": [
                        {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                        {"optionId": "reject-once", "name": "Reject once", "kind": "reject_once"}
                    ]
                }
            })
            # Wait for client response before completing prompt.
        threading.Thread(target=ask_and_finish, args=(sid, mid), daemon=True).start()
        pending_prompt = mid
    elif "result" in msg and msg.get("id") == 999:
        send({"id": pending_prompt, "result": {"stopReason": "end_turn"}})
    elif mid is not None and method is not None:
        send({"id": mid, "result": {}})
"##;
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("agent");
        koko_protocol::process::write_executable(&binary, FAKE_CURSOR_DOWNGRADE).unwrap();
        let config = SessionConfig {
            cwd: root.path().into(),
            model: None,
            effort: None,
            permission_mode: PermissionMode::FullAccess,
            native_tool_bridge: None,
            resume_session_id: Some("s-down".into()),
            resume_lacks_instructions: false,
            fork: false,
            rewind: None,
            binary: Some(binary),
            env: Default::default(),
            compaction: Default::default(),
            additional_dirs: Vec::new(),
        };
        let SpawnedSession { session, mut events } =
            tokio::time::timeout(Duration::from_secs(20), CursorAcpDriver.spawn(config)).await.unwrap().unwrap();
        session.set_permission_mode(PermissionMode::Supervised).await.unwrap();
        session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
        let req_id = loop {
            match tokio::time::timeout(Duration::from_secs(10), events.recv()).await.unwrap().unwrap() {
                DriverEvent::PermissionRequest { request_id, .. } => break request_id,
                DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. } => {
                    panic!("session auto-approved instead of prompting user after downgrade to Supervised");
                }
                _ => {}
            }
        };
        session.respond_permission(&req_id, &ApprovalDecision::Deny { reason: None }).await.unwrap();
        while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), events.recv()).await.unwrap() {
            if matches!(ev, DriverEvent::TurnCompleted { .. }) {
                break;
            }
        }
        session.close().await.unwrap();
    }
}
