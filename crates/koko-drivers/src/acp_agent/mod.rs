//! Any agent that speaks the Agent Client Protocol: one from the ACP registry or a command the user
//! typed in. One harness (`ProviderKind::Acp`), one account per agent.
//!
//! A flavor of the shared ACP client (`crate::acp`) like Grok Build; what is generic lives here and
//! what one agent needs beyond plain ACP lives in a named module under `flavors/`, never as an
//! `if agent_id == …` in this file.
//!
//! - The daemon hands each session (and probe) its agent through [`LAUNCH_ENV`] in the environment,
//!   the way Cursor's account files travel (`KOKO_CURSOR_AUTH_FILE`). It never reaches the agent.
//! - A status probe only runs `initialize` (`probe.rs`): it never opens a session, which could start
//!   MCP servers, run hooks or a sign-in. Models, effort and session modes are learned from the last
//!   real session and kept in `<cache>/acp-agents/<instance>.json`.
//! - Saved sessions are listed and read by `sessions::acp_agent` (`session/list`, `session/load`), in a process of
//!   their own that runs no tool.
//! - Permissions follow the thread's mode (`policy.rs`); only the modes the agent itself can honor are
//!   offered.
//! - ACP V2 is offered first and V1 is the fallback, as in T3 Code (`acp/wire.rs`, shared by every ACP flavor).

mod flavors;
pub mod policy;
pub mod probe;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    InitializeResponse, Meta, PermissionOption, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionModeState,
};
use async_trait::async_trait;
use koko_protocol::methods::AcpAgentCapabilities;
use koko_protocol::process::NoWindow;
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use koko_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::acp::{self, AcpFlavor, ConfigSelection, Startup, stderr_text};
use crate::{AgentDriver, DriverError, DriverEvent, ProbeContext, Result, SessionConfig, SpawnedSession};

pub use flavors::Quirks;

/// The environment key that carries a session's [`Launch`]. Koko's own; removed before the agent starts.
pub const LAUNCH_ENV: &str = "KOKO_ACP_LAUNCH";

/// How to start one ACP agent, as the daemon resolved it from the account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Launch {
    /// The account's instance id.
    pub instance: String,
    /// The agent as people read it.
    pub name: String,
    /// An absolute path, or a name looked up on `PATH`.
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_id: Option<String>,
}

impl Launch {
    pub fn to_env_value(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// The launch an environment carries.
    pub fn from_env<'a>(env: impl IntoIterator<Item = (&'a String, &'a String)>) -> Option<Launch> {
        env.into_iter().find(|(key, _)| key.as_str() == LAUNCH_ENV).and_then(|(_, value)| serde_json::from_str(value).ok())
    }

    /// The program, resolved: an absolute path that exists, or the first match on `PATH` (the agent's
    /// own `PATH` first, for an npm or uv tool folder the daemon put there).
    pub fn resolve_program(&self, path_env: Option<&str>) -> Result<PathBuf> {
        let program = Path::new(&self.program);
        if program.is_absolute() {
            return if program.is_file() { Ok(program.to_path_buf()) } else { Err(DriverError::BinaryNotFound(self.program.clone())) };
        }
        let cwd = std::env::current_dir().unwrap_or_default();
        let found = match path_env {
            Some(path) => which::which_in(&self.program, Some(path), &cwd).ok(),
            None => None,
        };
        found.or_else(|| which::which(&self.program).ok()).ok_or_else(|| DriverError::BinaryNotFound(self.program.clone()))
    }

    fn quirks(&self) -> &'static dyn Quirks {
        flavors::for_agent(self.registry_id.as_deref(), &self.program)
    }
}

/// What Koko learned about an agent from its last session: what to offer before the next one starts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Learned {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<AcpAgentCapabilities>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ProviderModel>,
    /// The agent's config option that picks the model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_option: Option<String>,
    /// The agent's config option that sets the reasoning effort, and its values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_option: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    /// The session modes the agent advertised.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub modes: Vec<String>,
    /// True after a start or probe failed authentication, until a session binds or credentials change.
    #[serde(default, skip_serializing_if = "bool_is_false")]
    pub signed_out: bool,
}

fn bool_is_false(value: &bool) -> bool {
    !*value
}

impl Learned {
    pub fn read(path: &Path) -> Learned {
        std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    pub fn set_signed_out(path: &Path, signed_out: bool) {
        let mut learned = Learned::read(path);
        if learned.signed_out == signed_out {
            return;
        }
        learned.signed_out = signed_out;
        learned.write(path);
    }

    fn write(&self, path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        if let Ok(bytes) = serde_json::to_vec_pretty(self)
            && std::fs::write(&tmp, bytes).is_ok()
        {
            let _ = std::fs::rename(&tmp, path);
        }
    }

    /// The models, effort and options a session's config offers.
    fn take_options(&mut self, options: &[SessionConfigOption]) {
        let options: Vec<Value> = options.iter().filter_map(|option| serde_json::to_value(option).ok()).collect();
        if let Some(model) = options.iter().find(|option| is_model_option(option)) {
            self.model_option = model["id"].as_str().map(str::to_owned);
            let current = model["currentValue"].as_str().unwrap_or_default().to_owned();
            self.models = select_values(model)
                .into_iter()
                .map(|(value, name, description)| ProviderModel {
                    is_default: value == current,
                    id: value,
                    display_name: name,
                    resolved_id: None,
                    description,
                    provider: None,
                    efforts: vec![],
                    efforts_reported: false,
                    default_effort: None,
                    parameters: vec![],
                    variants: Vec::new(),
                    image_input: None,
                    audio_input: None,
                })
                .collect();
        }
        if let Some(effort) = options.iter().find(|option| is_effort_option(option)) {
            self.effort_option = effort["id"].as_str().map(str::to_owned);
            self.efforts = select_values(effort).into_iter().map(|(value, ..)| value).collect();
        }
    }
}

/// The option that picks the model: category `model` (or, from an agent that sets no category, id `model`).
fn is_model_option(option: &Value) -> bool {
    option["type"] == "select" && (option["category"] == "model" || option["category"].is_null() && option["id"] == "model")
}

/// The option that sets the reasoning effort: category `thought_level` (Mistral Vibe says `thinking`).
fn is_effort_option(option: &Value) -> bool {
    option["type"] == "select" && matches!(option["category"].as_str(), Some("thought_level" | "thinking"))
}

/// A select option's values, grouped or not: `(value, name, description)`.
fn select_values(option: &Value) -> Vec<(String, String, Option<String>)> {
    let one = |value: &Value| {
        let id = value["value"].as_str()?.to_owned();
        let name = value["name"].as_str().filter(|name| !name.trim().is_empty()).unwrap_or(&id).to_owned();
        Some((id, name, value["description"].as_str().map(str::to_owned)))
    };
    let mut out = Vec::new();
    for entry in option["options"].as_array().into_iter().flatten() {
        match entry["options"].as_array() {
            Some(group) => out.extend(group.iter().filter_map(one)),
            None => out.extend(one(entry)),
        }
    }
    out
}

/// A model id that only means "whatever the agent defaults to": never sent to the agent.
fn is_default_sentinel(model: &str) -> bool {
    matches!(model.trim(), "" | "default" | "auto")
}

pub struct AcpAgentDriver {
    /// `<cache>/acp-agents`, where what each agent's sessions taught Koko is kept.
    learned_dir: Option<PathBuf>,
}

impl AcpAgentDriver {
    pub fn new(cache_dir: Option<&Path>) -> Self {
        Self { learned_dir: cache_dir.map(|dir| dir.join("acp-agents")) }
    }

    fn learned_path(&self, instance: &str) -> Option<PathBuf> {
        let safe = instance.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        self.learned_dir.as_ref().filter(|_| safe && !instance.is_empty()).map(|dir| dir.join(format!("{instance}.json")))
    }

    /// What this agent taught Koko in its last session.
    pub fn learned(&self, instance: &str) -> Learned {
        self.learned_path(instance).map(|path| Learned::read(&path)).unwrap_or_default()
    }

    /// Start the agent with `initialize` only and keep what it says it can do.
    pub async fn probe_capabilities(&self, launch: &Launch, context: &ProbeContext) -> Result<AcpAgentCapabilities> {
        let bin = launch.resolve_program(context.env.get("PATH").map(String::as_str))?;
        let cwd = context.cwd.clone().unwrap_or_else(std::env::temp_dir);
        let capabilities = match probe::initialize(&bin, &launch.args, &context.env, &cwd).await {
            Ok(capabilities) => capabilities,
            Err(error) => {
                if let Some(path) = self.learned_path(&launch.instance)
                    && crate::failure::is_signed_out(ProviderKind::Acp, &error.to_string())
                {
                    Learned::set_signed_out(&path, true);
                }
                return Err(error);
            }
        };
        if let Some(path) = self.learned_path(&launch.instance) {
            let mut learned = Learned::read(&path);
            learned.capabilities = Some(capabilities.clone());
            learned.write(&path);
        }
        Ok(capabilities)
    }

    /// A status for one agent, from `initialize` and what its last session taught Koko.
    async fn status_of(&self, launch: &Launch, context: &ProbeContext) -> ProviderStatus {
        let learned = self.learned(&launch.instance);
        let mut status = ProviderStatus {
            kind: ProviderKind::Acp,
            display_name: launch.name.clone(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: policy::offered_modes(&learned.modes),
            // ACP can't drop turns from a conversation: a rollback starts a fresh session (the daemon's handoff).
            supports_fork: false,
            supports_model_switch: learned.model_option.is_some(),
            supports_effort_switch: learned.effort_option.is_some(),
            supported_efforts: learned.efforts.clone(),
            models: learned.models.clone(),
            instances: vec![launch.instance.clone()],
        };
        // The agent's prompt capability is per agent, not per model: every
        // model it offers shares whether images can be sent at all.
        if let Some(capabilities) = &learned.capabilities {
            for model in &mut status.models {
                model.image_input = Some(capabilities.images);
                model.audio_input = Some(capabilities.audio);
            }
        }
        match self.probe_capabilities(launch, context).await {
            Ok(capabilities) => {
                for model in &mut status.models {
                    model.image_input = Some(capabilities.images);
                    model.audio_input = Some(capabilities.audio);
                }
                status.available = true;
                status.version = capabilities.agent_version.clone();
                status.binary_path =
                    launch.resolve_program(context.env.get("PATH").map(String::as_str)).ok().map(|p| p.display().to_string());
            }
            Err(error) => status.unavailable_reason = Some(error.to_string()),
        }
        status
    }
}

#[async_trait]
impl AgentDriver for AcpAgentDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Acp
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_with_context(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        match Launch::from_env(&context.env) {
            Some(launch) => self.status_of(&launch, context).await,
            // No agent named: the harness as a whole, which has nothing to run by itself.
            None => ProviderStatus {
                kind: ProviderKind::Acp,
                display_name: ProviderKind::Acp.display_name().into(),
                available: false,
                binary_path: None,
                version: None,
                unavailable_reason: Some("Add an ACP agent in Settings → Agents.".into()),
                supported_permission_modes: policy::offered_modes(&[]),
                supports_fork: false,
                supports_model_switch: false,
                supports_effort_switch: false,
                supported_efforts: vec![],
                models: vec![],
                instances: vec![],
            },
        }
    }

    fn supports_fork(&self) -> bool {
        false
    }

    // Saved sessions come from the agent itself (`session/list`, `session/load`), never from a status probe.
    async fn list_sessions(
        &self,
        context: &ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<koko_protocol::methods::SessionsListResult> {
        crate::sessions::list(ProviderKind::Acp, context, cursor, query).await
    }

    async fn read_session(&self, context: &ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(ProviderKind::Acp, context, id).await
    }

    async fn open_session_reader(&self, context: &ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(ProviderKind::Acp, context).await
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        let launch = Launch::from_env(&config.env).ok_or_else(|| {
            DriverError::problem(
                Problem::new(ProblemKind::NotFound, "no ACP agent in the session's environment")
                    .with_subject("acp")
                    .with_copy("Choose an ACP agent", "This thread's agent was removed. Pick another agent for it, or add one in Settings.")
                    .with_action(
                        ProblemAction::new("open_settings", "Open Settings")
                            .with_params(serde_json::json!({ "section": "agents", "anchor": "acp-agents" })),
                    ),
            )
        })?;
        let learned = self.learned_path(&launch.instance);
        acp::spawn(Agent { quirks: launch.quirks(), launch, learned, last_options: Mutex::new(None) }, config).await
    }
}

/// One ACP agent as a flavor of the shared client.
struct Agent {
    launch: Launch,
    quirks: &'static dyn Quirks,
    /// Where what this session teaches is kept.
    learned: Option<PathBuf>,
    /// The options last recorded, so an unchanged update writes nothing.
    last_options: Mutex<Option<Vec<SessionConfigOption>>>,
}

impl Agent {
    fn problem(&self, kind: ProblemKind, detail: &str, title: String, hint: &str) -> Problem {
        Problem::new(kind, detail).with_subject("acp").with_copy(title, hint)
    }

    fn settings_action() -> ProblemAction {
        ProblemAction::new("open_settings", "Open Settings").with_params(serde_json::json!({ "section": "agents", "anchor": "acp-agents" }))
    }
}

impl AcpFlavor for Agent {
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Acp;
    // An agent may leave `session/load` unanswered once it has replayed the conversation.
    const REPLAY_IDLE: Option<Duration> = Some(acp::LOAD_REPLAY_IDLE);
    const LOAD_TIMEOUT: Option<Duration> = Some(acp::LOAD_TIMEOUT);
    // ACP has no system channel: the guide rides on the first ordinary prompt.
    const CARRIES_GUIDE: bool = true;
    const AGENT_IMAGES: bool = true;
    // Koko's answers follow the mode the thread is in now.
    const POLICY_FOLLOWS_MODE: bool = true;
    // A plain ACP agent can't take a prompt during a turn: the daemon sends it as the next message.
    const STEER_FALLBACK: bool = true;
    const ENDS_WITH_PROCESS: bool = true;
    const NO_MODE_SWITCH: &'static str = "This agent has no session mode for that permission mode";
    const NO_EFFORT_SWITCH: &'static str = "This agent has no reasoning effort option";

    fn name(&self) -> &str {
        &self.launch.name
    }

    fn binary(&self, config: &SessionConfig) -> Result<PathBuf> {
        self.launch.resolve_program(config.env.get("PATH").map(String::as_str))
    }

    fn command(&self, bin: &Path, config: &SessionConfig) -> Command {
        agent_command(&self.launch, bin, &config.env)
    }

    fn startup_error(&self, step: Startup, detail: &str, stderr: &str) -> DriverError {
        DriverError::problem(startup_problem(self, step, detail, stderr))
    }

    fn exited_during_startup(&self, stderr: &std::sync::Mutex<String>) -> DriverError {
        let stderr = stderr_text(stderr);
        let detail = if stderr.is_empty() {
            format!("{} exited during startup", self.launch.program)
        } else {
            format!("{} exited during startup: {stderr}", self.launch.program)
        };
        DriverError::problem(startup_problem(self, Startup::Launch, &detail, &stderr))
    }

    fn session_mode_in(&self, mode: PermissionMode, modes: Option<&SessionModeState>) -> Option<&'static str> {
        let advertised: Vec<String> = modes.into_iter().flat_map(|m| m.available_modes.iter().map(|mode| mode.id.to_string())).collect();
        policy::session_mode(mode, &advertised)
    }

    fn config_selection(&self, model: Option<&str>, effort: Option<&str>, options: &[SessionConfigOption]) -> Option<ConfigSelection> {
        let options: Vec<Value> = options.iter().filter_map(|option| serde_json::to_value(option).ok()).collect();
        let mut selection = ConfigSelection::default();
        // An option is written only once the agent advertised it, and "default" is never sent.
        if let (Some(model), Some(option)) = (model.filter(|m| !is_default_sentinel(m)), options.iter().find(|o| is_model_option(o)))
            && let Some(id) = option["id"].as_str()
        {
            selection.writes.push((id.to_owned(), model.to_owned()));
            selection.model = Some(model.to_owned());
        }
        if let (Some(effort), Some(option)) = (effort.filter(|e| !is_default_sentinel(e)), options.iter().find(|o| is_effort_option(o)))
            && let Some(id) = option["id"].as_str()
        {
            selection.writes.push((id.to_owned(), effort.to_owned()));
        }
        Some(selection)
    }

    fn effort_option(&self, options: &[SessionConfigOption]) -> Option<String> {
        options
            .iter()
            .filter_map(|option| serde_json::to_value(option).ok())
            .find(is_effort_option)
            .and_then(|option| option["id"].as_str().map(str::to_owned))
    }

    fn session_bound(&self, init: &InitializeResponse, protocol: u32, modes: Option<&SessionModeState>, options: &[SessionConfigOption]) {
        let Some(path) = &self.learned else { return };
        {
            let mut last = self.last_options.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if last.as_deref() == Some(options) && modes.is_none() {
                return;
            }
            *last = Some(options.to_vec());
        }
        let mut learned = Learned::read(path);
        learned.signed_out = false;
        learned.take_options(options);
        if let Some(modes) = modes {
            learned.modes = modes.available_modes.iter().map(|mode| mode.id.to_string()).collect();
        }
        if let Ok(value) = serde_json::to_value(init) {
            let mut capabilities = probe::capabilities(&value);
            capabilities.protocol_version = protocol;
            // The session's typed answer drops what an `env_var` method asks for; the probe read it whole.
            if let Some(old) = learned.capabilities.take()
                && capabilities.auth_methods.iter().all(|method| method.env.is_empty())
            {
                capabilities.auth_methods = old.auth_methods;
            }
            learned.capabilities = Some(capabilities);
        }
        learned.write(path);
    }

    // The agent's own sign-in (T3 Code: the first `agent` method); keys and terminal sign-ins are set up in Settings.
    fn auth_on_required(&self, init: &InitializeResponse) -> Option<String> {
        let value = serde_json::to_value(init).ok()?;
        probe::capabilities(&value)
            .auth_methods
            .into_iter()
            .find(|method| method.kind == koko_protocol::methods::AcpAuthKind::Agent)
            .map(|method| method.id)
    }

    fn auto_permission(&self, mode: PermissionMode, request: &RequestPermissionRequest, cwd: &Path) -> Option<RequestPermissionResponse> {
        policy::auto_response(mode, &request.tool_call.fields, cwd, &request.options)
    }

    fn permission_answer(
        &self,
        options: &[PermissionOption],
        decision: Option<&ApprovalDecision>,
    ) -> (RequestPermissionResponse, Option<String>) {
        acp::permission_response(self.name(), None, options, decision)
    }

    fn turn_usage(&self, meta: Option<&Meta>) -> (Usage, Option<f64>) {
        if !self.quirks.reports_turn_usage() {
            return (Usage::default(), None);
        }
        (acp::per_turn_usage(meta.and_then(|meta| meta.get(acp::wire::PROMPT_USAGE))), None)
    }

    fn prompt_failure(&self, error: &agent_client_protocol::Error) -> DriverEvent {
        if let Some(event) = self.quirks.prompt_failure(i32::from(error.code), &error.to_string()) {
            return event;
        }
        DriverEvent::turn_failed(ProviderKind::Acp, error.to_string())
    }
}

/// The agent's process as a session starts it: its arguments, the account's environment without Koko's launch key, and
/// its flavor's tweaks. The session reader (`sessions::acp_agent`) starts it the same way.
pub(crate) fn agent_command<'a>(launch: &Launch, bin: &Path, env: impl IntoIterator<Item = (&'a String, &'a String)>) -> Command {
    let mut cmd = Command::new(bin).no_window();
    koko_protocol::process::strip_spawn_env(&mut cmd);
    cmd.args(&launch.args);
    for (key, value) in env {
        if koko_protocol::process::is_stripped_spawn_env(key) {
            continue;
        }
        // An empty value is a credential the account didn't configure: the agent must not inherit
        // the daemon's (another account's key, another agent's).
        if value.is_empty() {
            cmd.env_remove(key);
        } else {
            cmd.env(key, value);
        }
    }
    launch.quirks().command(&mut cmd);
    cmd
}

/// What a failed start means: signed out (with Settings to add a key or sign in), a cause `failure::classify`
/// names (offline, a usage limit), or else the step that failed.
fn startup_problem(agent: &Agent, step: Startup, detail: &str, stderr: &str) -> Problem {
    let name = agent.name();
    if crate::failure::is_signed_out(ProviderKind::Acp, detail) || crate::failure::is_signed_out(ProviderKind::Acp, stderr) {
        if let Some(path) = &agent.learned {
            Learned::set_signed_out(path, true);
        }
        return agent
            .problem(
                ProblemKind::SignedOut,
                detail,
                format!("Sign in to {name}"),
                "Add its key or sign in from Settings → Agents, then send your message again.",
            )
            .with_action(Agent::settings_action());
    }
    if let Some(problem) = crate::failure::classify(ProviderKind::Acp, detail) {
        return problem;
    }
    let (title, hint) = match step {
        Startup::Launch => (format!("{name} quit while starting"), "Check its command in Settings → Agents, then try again."),
        Startup::Initialize => (format!("{name} didn't start"), "Check its command in Settings → Agents, then try again."),
        Startup::NewSession => (format!("{name} couldn't start a conversation"), "Try again. If it keeps happening, copy the details."),
        Startup::Resume => (format!("{name} couldn't reopen this conversation"), "Try again, or start a new thread if it keeps happening."),
        Startup::ResumeTimedOut => {
            (format!("{name} didn't reopen this conversation"), "It didn't answer in time. Try again, or start a new thread.")
        }
    };
    agent.problem(ProblemKind::Internal, detail, title, hint).with_action(ProblemAction::retry("Try again"))
}

/// The environment of an ACP agent's process: Koko's launch key, the account's own variables, and
/// every credential the account didn't set emptied (the driver removes those), so an agent never
/// inherits another account's key from the daemon.
pub fn agent_environment(launch: &Launch, account_env: &BTreeMap<String, String>, credential_keys: &[&str]) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = credential_keys.iter().map(|key| ((*key).to_owned(), String::new())).collect();
    env.extend(account_env.iter().map(|(key, value)| (key.clone(), value.clone())));
    env.insert(LAUNCH_ENV.into(), launch.to_env_value());
    env
}

#[cfg(test)]
mod tests;
