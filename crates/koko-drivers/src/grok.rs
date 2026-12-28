//! Grok Build driver: ACP over stdio (`grok agent stdio`).
//!
//! A flavor of the shared ACP client (`crate::acp`), which owns the session; this file holds what is Grok's own.
//!
//! Seen from a real `grok` 1.0.92 (`grok --help`, `grok agent --help`, and `initialize` /
//! `session/new` without a login):
//! - `--permission-mode <default|acceptEdits|auto|dontAsk|bypassPermissions|plan>` and
//!   `--no-auto-update` are top-level options; `--always-approve` belongs to `agent`.
//! - `initialize` answers `promptCapabilities.image: true`, `loadSession: true`, and
//!   `_meta.modelState` with each model's `totalContextTokens` and `reasoningEfforts`.
//! - Grok reads `GROK_HOME` (it wrote its `config.toml`, `sessions/` and `logs/` there).
//! - `session/new` while signed out fails with `-32000 Authentication required`.
//!
//! Cursor's CLI and Grok Build are one product since `grok` 2.0: one binary, one sign-in and one model
//! list, Cursor's included. Seen from signed-in `grok` 2.0.25 sessions:
//! - `initialize`'s `_meta.modelState` names every model, with its efforts, context windows and other
//!   settings (`modelOptions`, such as Speed). A setting is picked in the model id: `grok-4.7[fast=true]`.
//!   A plain id keeps the settings the session already has, so Koko always writes them all.
//! - `x.ai/interject` puts a message in the running turn; `x.ai/session/steer_settled` says it was read.
//! - A subagent is announced by `subagent_spawned` and streams under its own session id.
//!
//! What comes from T3 Code's former Grok provider and not from those sessions is marked "(T3 Code)".

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use agent_client_protocol::UntypedMessage;
use agent_client_protocol::schema::v1::{
    ContentBlock, InitializeResponse, Meta, PermissionOption, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption,
    SessionModeState, ToolCall as AcpToolCall, ToolCallUpdateFields, ToolKind,
};
use async_trait::async_trait;
use koko_protocol::process::NoWindow;
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use koko_protocol::*;
use serde_json::{Map, Value, json};
use tokio::process::Command;

use crate::acp::{self, AcpFlavor, Ask, ConfigSelection, Extension, ExtensionAsk, Startup, ToolIdentity, rejects_arguments, stderr_text};
use crate::binary::{at_least, resolve, version_of};
use crate::{
    AgentDriver, DriverError, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, ProbeContext, Result, SessionConfig, SpawnedSession,
    SteerOutcome,
};

/// Minimum Grok Build version that ships a stable `agent stdio` ACP mode.
const MIN_VERSION: (u64, u64, u64) = (0, 2, 0);

/// Keeps every short-lived `grok` (`--version`, `models`, `--help`) from starting Grok's updater.
/// Sessions also pass `--no-auto-update`.
pub const DISABLE_AUTOUPDATER: (&str, &str) = ("GROK_DISABLE_AUTOUPDATER", "1");

/// JSON-RPC error code Grok uses for a usage limit (T3 Code, `xAiRateLimitedErrorCode`).
const RATE_LIMITED: i32 = -32003;

/// Grok's only session-scoped "allow always" option; its other allow-always options save a grant
/// for the whole project (T3 Code, `grokApprovalOptions`).
const ALLOW_EDITS_SESSION: &str = "allow-edits-session";

pub struct GrokDriver;

impl GrokDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let kind = self.kind();
        let mut status = ProviderStatus {
            kind,
            display_name: kind.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            // Supervised and Accept edits launch Grok with `--permission-mode default` and answer its
            // `session/request_permission` (Koko accepts workspace edits itself in Accept edits); Auto
            // is xAI's own classifier, which asks only for what it refuses; Full access is `--always-approve`.
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };

        let bin = match resolve(kind, context.binary.as_ref()) {
            Ok(b) => b,
            Err(e) => {
                status.unavailable_reason = Some(format!("{e}. {}", install_hint()));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());

        match version_of(&bin, &["--version"]).await {
            Some(v) => {
                let ok = at_least(&v, MIN_VERSION);
                status.available = ok;
                status.version = Some(v.clone());
                if !ok {
                    status.unavailable_reason =
                        Some(format!("Grok Build {v} is older than the required {}.{}.{}", MIN_VERSION.0, MIN_VERSION.1, MIN_VERSION.2));
                }
                if ok {
                    let (models, reason) = discover_models(&bin, context).await;
                    for effort in models.iter().flat_map(|model| &model.efforts) {
                        if !status.supported_efforts.contains(effort) {
                            status.supported_efforts.push(effort.clone());
                        }
                    }
                    status.models = models;
                    // The executable still works: a thread can use Grok's configured model.
                    status.unavailable_reason = reason;
                }
            }
            None => {
                status.unavailable_reason = Some("could not run `grok --version`".into());
            }
        }
        status
    }
}

/// Best-effort model list, with a short reason when the list is empty so the picker can say why.
/// The provider stays available either way: a thread can use Grok's configured model.
async fn discover_models(bin: &std::path::Path, context: &ProbeContext) -> (Vec<ProviderModel>, Option<String>) {
    discover_models_with_timeout(bin, context, Duration::from_secs(8)).await
}

async fn discover_models_with_timeout(
    bin: &std::path::Path,
    context: &ProbeContext,
    timeout: Duration,
) -> (Vec<ProviderModel>, Option<String>) {
    let catalog = initialize_catalog(bin, context, timeout).await;
    if !catalog.is_empty() {
        return (catalog, None);
    }
    // A `grok` that reports no catalog at `initialize` still prints its model ids.
    let mut cmd = Command::new(bin).no_window();
    cmd.args(["models"]).stdin(std::process::Stdio::null()).kill_on_drop(true);
    if let Some(cwd) = &context.cwd {
        cmd.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut cmd, &context.env);
    cmd.env(DISABLE_AUTOUPDATER.0, DISABLE_AUTOUPDATER.1);
    if let Some(grok_home) = grok_home_for_child(context.env.get("GROK_HOME").map(String::as_str)) {
        cmd.env("GROK_HOME", grok_home);
    }

    let output = match tokio::time::timeout(timeout, crate::process_tree::output(&mut cmd)).await {
        Err(_) => {
            return (
                Vec::new(),
                Some(
                    "Grok Build's models could not be listed: listing timed out. Start a thread to use its configured model, or refresh models."
                        .into(),
                ),
            );
        }
        Ok(Err(_)) => {
            return (
                Vec::new(),
                Some("Grok Build's models could not be listed. Start a thread to use its configured model, or refresh models.".into()),
            );
        }
        Ok(Ok(output)) => output,
    };
    if !output.status.success() {
        // The exit code is the bounded detail; Grok's own output can carry paths and stays out.
        let code = output.status.code().map(|code| format!(" (exit code {code})")).unwrap_or_default();
        return (
            Vec::new(),
            Some(format!(
                "Grok Build's models could not be listed{code}. Check you are signed in, then refresh models, or start a thread to use its configured model."
            )),
        );
    }
    let models = parse_models(&String::from_utf8_lossy(&output.stdout));
    if models.is_empty() {
        return (
            models,
            Some(
                "Grok Build listed no models. Check you are signed in, then refresh models, or start a thread to use its configured model."
                    .into(),
            ),
        );
    }
    (models, None)
}

/// The models `grok agent stdio` reports at `initialize`; empty when it reports none. No session is
/// opened, so no MCP server, hook or model turn runs.
async fn initialize_catalog(bin: &Path, context: &ProbeContext, timeout: Duration) -> Vec<ProviderModel> {
    let args: Vec<String> = ["--no-auto-update", "agent", "stdio"].map(String::from).into();
    let mut env = context.env.clone();
    env.insert(DISABLE_AUTOUPDATER.0.into(), DISABLE_AUTOUPDATER.1.into());
    if let Some(grok_home) = grok_home_for_child(context.env.get("GROK_HOME").map(String::as_str)) {
        env.insert("GROK_HOME".into(), grok_home.to_string_lossy().into_owned());
    }
    let cwd = context.cwd.clone().unwrap_or_else(std::env::temp_dir);
    match crate::acp_agent::probe::initialize_answer(bin, &args, &env, &cwd, timeout).await {
        Ok(answer) => catalog_models(&answer["_meta"]["modelState"]),
        Err(error) => {
            tracing::debug!(%error, "grok did not answer initialize; reading `grok models` instead");
            Vec::new()
        }
    }
}

/// The parameter that picks a model's context window, as the model id takes it.
const CONTEXT: &str = "context";

/// The most setting combinations offered for one model. Grok's models have two settings of two values.
const MAX_VARIANTS: usize = 64;

/// A context window as people read it: 256K, 1M.
fn window_label(tokens: u64) -> String {
    if tokens >= 1_000_000 && tokens.is_multiple_of(100_000) {
        let millions = tokens as f64 / 1_000_000.0;
        format!("{millions}M")
    } else {
        format!("{}K", tokens / 1000)
    }
}

/// A model id with its settings, as Grok takes it: `grok-4.7[context=500000,fast=true]`.
fn selector(base: &str, params: &BTreeMap<String, String>) -> String {
    if params.is_empty() {
        return base.to_owned();
    }
    let params: Vec<String> = params.iter().map(|(id, value)| format!("{id}={value}")).collect();
    format!("{base}[{}]", params.join(","))
}

/// The model id and settings of a selector.
fn parse_selector(id: &str) -> (&str, BTreeMap<String, String>) {
    let Some((base, params)) = id.strip_suffix(']').and_then(|id| id.split_once('[')) else { return (id, BTreeMap::new()) };
    let params = params.split(',').filter_map(|param| param.split_once('=')).map(|(id, value)| (id.trim().into(), value.trim().into()));
    (base, params.collect())
}

/// A Cursor chat's model as the same model in Grok's list, with its speed and context window: Cursor's SDK
/// kept a pick as `cursor-model:` and base64 JSON. `None` when Grok does not list that model.
pub fn from_cursor_model(model: &str, catalog: &[ProviderModel]) -> Option<String> {
    use base64::Engine;
    let (base, picked) = match model.strip_prefix("cursor-model:") {
        Some(encoded) => {
            let json = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded.trim().trim_end_matches('=')).ok()?;
            let selection: Value = serde_json::from_slice(&json).ok()?;
            let picked: BTreeMap<String, String> = selection["params"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|param| Some((param["id"].as_str()?.to_owned(), window_tokens(param["value"].as_str()?))))
                .collect();
            (selection["id"].as_str()?.to_owned(), picked)
        }
        None => {
            let (base, picked) = parse_selector(model);
            (base.to_owned(), picked)
        }
    };
    let entry = catalog.iter().find(|entry| entry.id == base)?;
    let wanted = |id: &str, default: &str| picked.get(id).cloned().unwrap_or_else(|| default.to_owned());
    let variant = entry.variants.iter().find(|variant| {
        entry.parameters.iter().all(|parameter| variant.params.get(&parameter.id) == Some(&wanted(&parameter.id, &parameter.default)))
    });
    Some(variant.map_or_else(|| entry.id.clone(), |variant| variant.id.clone()))
}

/// A setting's value, with a context size (`500k`, `1m`) as its token count.
fn window_tokens(value: &str) -> String {
    let scaled = |digits: &str, scale: u64| digits.parse::<u64>().ok().map(|count| (count * scale).to_string());
    let lower = value.to_ascii_lowercase();
    let tokens =
        lower.strip_suffix('k').and_then(|n| scaled(n, 1000)).or_else(|| lower.strip_suffix('m').and_then(|n| scaled(n, 1_000_000)));
    tokens.unwrap_or_else(|| value.to_owned())
}

/// Grok's own model list (`_meta.modelState` of `initialize`): one row per model, its settings besides
/// effort as parameters, and each combination of them as a variant whose id is the selector Grok takes.
/// The default combination keeps the plain model id.
fn catalog_models(state: &Value) -> Vec<ProviderModel> {
    let current = state["currentModelId"].as_str();
    let text = |value: &Value| value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let model = |model: &Value| -> Option<ProviderModel> {
        let id = text(&model["modelId"])?;
        let meta = &model["_meta"];
        let levels = meta["reasoningEfforts"].as_array().map(Vec::as_slice).unwrap_or_default();
        let efforts: Vec<String> = levels.iter().filter_map(|level| text(&level["value"]).or_else(|| text(&level["id"]))).collect();
        let default_effort = levels
            .iter()
            .find(|level| level["default"] == true)
            .and_then(|level| text(&level["value"]))
            .or_else(|| text(&meta["reasoningEffort"]))
            .filter(|effort| efforts.contains(effort));

        let mut parameters = Vec::new();
        let windows: Vec<u64> = meta["contextWindows"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect();
        if windows.len() > 1 {
            let default = meta["totalContextTokens"].as_u64().filter(|tokens| windows.contains(tokens)).unwrap_or(windows[0]);
            parameters.push(ModelParameter {
                id: CONTEXT.into(),
                label: "Context".into(),
                values: windows
                    .iter()
                    .map(|tokens| ModelParameterValue { value: tokens.to_string(), label: window_label(*tokens) })
                    .collect(),
                default: default.to_string(),
            });
        }
        for option in meta["modelOptions"].as_array().into_iter().flatten() {
            let Some(id) = text(&option["id"]) else { continue };
            let values: Vec<ModelParameterValue> = option["values"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|value| {
                    let id = text(&value["value"])?;
                    Some(ModelParameterValue { label: text(&value["name"]).unwrap_or_else(|| id.clone()), value: id })
                })
                .collect();
            let Some(first) = values.first().filter(|_| values.len() > 1) else { continue };
            let default = text(&option["currentValue"])
                .filter(|value| values.iter().any(|v| v.value == *value))
                .unwrap_or_else(|| first.value.clone());
            parameters.push(ModelParameter { label: text(&option["name"]).unwrap_or_else(|| id.clone()), id, values, default });
        }

        let mut combinations = vec![BTreeMap::new()];
        for parameter in &parameters {
            combinations = combinations
                .iter()
                .flat_map(|params: &BTreeMap<String, String>| {
                    parameter.values.iter().map(move |value| {
                        let mut params = params.clone();
                        params.insert(parameter.id.clone(), value.value.clone());
                        params
                    })
                })
                .take(MAX_VARIANTS)
                .collect();
        }
        let is_default = |id: &str, value: &str| parameters.iter().any(|parameter| parameter.id == id && parameter.default == value);
        let variants = if parameters.is_empty() {
            Vec::new()
        } else {
            combinations
                .into_iter()
                .map(|params| {
                    let changed = params.iter().filter(|(id, value)| !is_default(id, value)).map(|(k, v)| (k.clone(), v.clone())).collect();
                    ModelVariant { id: selector(&id, &changed), params, efforts: Vec::new(), default_effort: None }
                })
                .collect()
        };
        Some(ProviderModel {
            display_name: text(&model["name"]).unwrap_or_else(|| id.clone()),
            description: text(&model["description"]),
            is_default: current == Some(id.as_str()),
            id,
            resolved_id: None,
            provider: None,
            efforts,
            efforts_reported: true,
            default_effort,
            parameters,
            variants,
            image_input: None,
            audio_input: None,
        })
    };
    state["availableModels"].as_array().into_iter().flatten().filter_map(model).collect()
}

/// The account's plan usage and plan name, from `grok usage --json`. It asks Grok's background service,
/// which can take several seconds to start, and spends no usage of its own.
pub async fn read_account_usage(
    home: &Path,
    binary: Option<&PathBuf>,
    env: &BTreeMap<String, String>,
) -> Option<(Vec<UsageLimit>, Option<String>)> {
    let bin = resolve(ProviderKind::GrokBuild, binary).ok()?;
    let mut cmd = agent_command(&bin, &["usage", "--json"], env);
    cmd.current_dir(home).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = crate::process_tree::output(&mut cmd).await.ok()?;
    parse_usage(&serde_json::from_slice(&output.stdout).ok()?)
}

fn parse_usage(value: &Value) -> Option<(Vec<UsageLimit>, Option<String>)> {
    let used_percent = value["usedPercent"].as_f64()?;
    let (name, window_minutes) = match value["period"].as_str() {
        Some("weekly") => ("Weekly", Some(7 * 24 * 60)),
        Some("daily") => ("Daily", Some(24 * 60)),
        Some("monthly") => ("Monthly", Some(30 * 24 * 60)),
        _ => ("Plan", None),
    };
    let resets_at = value["resetsAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()).map(|at| at.timestamp());
    let limit = UsageLimit { name: name.into(), used_percent, window_minutes, resets_at, resets_text: None };
    Some((vec![limit], value["plan"].as_str().map(str::to_owned).filter(|plan| !plan.is_empty())))
}

/// `GROK_HOME` with a leading `~` expanded, from the provider's own environment or else the daemon's,
/// when it needs expanding: `grok` does not expand it itself.
fn grok_home_for_child(configured: Option<&str>) -> Option<PathBuf> {
    let inherited = std::env::var("GROK_HOME").ok();
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    crate::binary::grok_home_override(home.as_deref(), configured.or(inherited.as_deref()))
}

/// The vendor's published install commands, shown as text for the person to run; Koko never runs them.
pub(crate) const INSTALL_COMMAND_SHELL: &str = "curl -fsSL https://x.ai/cli/install.sh | bash";
pub(crate) const INSTALL_COMMAND_POWERSHELL: &str = "irm https://x.ai/cli/install.ps1 | iex";

/// How to get Grok Build when it is not installed, for this platform.
fn install_hint() -> String {
    install_hint_for(cfg!(windows))
}

fn install_hint_for(windows: bool) -> String {
    if windows {
        format!("Install Grok Build in PowerShell with: {INSTALL_COMMAND_POWERSHELL}, then restart Koko.")
    } else {
        format!("Install Grok Build with: {INSTALL_COMMAND_SHELL}, then restart Koko.")
    }
}

/// The models in `grok models` output: one per line, the id first and anything after it (a
/// "(default)" marker, a description) optional. Headings, blank lines and separators are skipped.
fn parse_models(text: &str) -> Vec<ProviderModel> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let starred = line.starts_with(['*', '>', '•']);
            let line = line.trim_start_matches(['*', '>', '•', '-', ' ']);
            let (id, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
            let id = id.trim_matches(['`', ',']);
            let first = id.chars().next()?;
            // Model ids look like `grok-4` or `grok-code-fast-1`; "Available models:" or "MODEL" do not.
            if !first.is_ascii_alphanumeric() || id.ends_with(':') || !id.contains(['-', '.']) && !id.chars().any(|c| c.is_ascii_digit()) {
                return None;
            }
            let rest = rest.trim();
            let marked_default = starred || rest.to_ascii_lowercase().contains("default");
            let description = rest.trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':')).to_string();
            Some(ProviderModel {
                id: id.to_string(),
                display_name: id.to_string(),
                resolved_id: None,
                description: (!description.is_empty()).then_some(description),
                provider: None,
                efforts: vec![],
                efforts_reported: false,
                default_effort: None,
                is_default: marked_default || id.contains("grok-build"),
                parameters: vec![],
                variants: Vec::new(),
                image_input: None,
                audio_input: None,
            })
        })
        .collect()
}

#[async_trait]
impl AgentDriver for GrokDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::GrokBuild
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
        acp::spawn(Grok::default(), config).await
    }
}

/// The command that runs a session of `grok`, or reads its saved ones.
pub(crate) fn agent_command(bin: &Path, args: &[&str], env: &BTreeMap<String, String>) -> Command {
    let mut cmd = Command::new(bin).no_window();
    cmd.args(args);
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    cmd.env(DISABLE_AUTOUPDATER.0, DISABLE_AUTOUPDATER.1);
    if let Some(grok_home) = grok_home_for_child(env.get("GROK_HOME").map(String::as_str)) {
        cmd.env("GROK_HOME", grok_home);
    }
    cmd
}

/// Grok Build as an ACP flavor, with what one session has told it.
#[derive(Default)]
pub(crate) struct Grok {
    state: StdMutex<GrokState>,
}

#[derive(Default)]
struct GrokState {
    /// The models `initialize` listed.
    catalog: Vec<ProviderModel>,
    /// The model in use, as a selector (`None`: Grok's own default).
    model: Option<String>,
    /// Subagent calls whose subagent has not been announced yet.
    spawning: Vec<Spawning>,
    /// Announced subagents by session id: the task, and the tool call that started it.
    children: HashMap<String, (String, Option<String>)>,
}

/// A call of the subagent tool: its id, and what it asked for.
struct Spawning {
    tool_call_id: String,
    description: String,
    prompt: Option<String>,
}

impl GrokState {
    fn model_named(&self, base: &str) -> Option<&ProviderModel> {
        self.catalog.iter().find(|model| model.id == base)
    }

    /// The model in use and its settings.
    fn current(&self) -> Option<(&ProviderModel, BTreeMap<String, String>)> {
        match self.model.as_deref() {
            Some(model) => {
                let (base, params) = parse_selector(model);
                Some((self.model_named(base)?, params))
            }
            None => Some((self.catalog.iter().find(|model| model.is_default)?, BTreeMap::new())),
        }
    }
}

impl Grok {
    fn lock(&self) -> std::sync::MutexGuard<'_, GrokState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// What the name of a subagent's task starts with.
pub const TASK_PREFIX: &str = "grok:";
/// Grok's own name for the tool that starts a subagent.
const SPAWN_TOOL: &str = "spawn_subagent";
/// Grok's own name for its checklist tool; ACP's `plan` updates carry the same list whole.
const TODO_TOOL: &str = "todo_write";

fn xai_tool_name(meta: Option<&Meta>) -> Option<&str> {
    meta?.get("x.ai/tool")?.get("name")?.as_str().map(str::trim).filter(|name| !name.is_empty())
}

impl AcpFlavor for Grok {
    const CHILD_SESSIONS: bool = true;
    const PLAN_AS_TOOL: bool = true;
    const INTERJECTS: bool = true;
    // What is picked during a turn applies to the next one.
    const CONFIG_AT_NEXT_PROMPT: bool = true;
    const EFFORT_OPTION: Option<&'static str> = Some("reasoning_effort");
    // Grok can leave `session/load` unanswered once it has replayed the conversation.
    const REPLAY_IDLE: Option<Duration> = Some(crate::acp::LOAD_REPLAY_IDLE);
    const LOAD_TIMEOUT: Option<Duration> = Some(crate::acp::LOAD_TIMEOUT);
    type Completion = PromptComplete;
    const KIND: ProviderKind = ProviderKind::GrokBuild;
    // Without a system channel (`system_prompt_meta`), and on a resume that lacks it, the guide rides on the first ordinary prompt.
    const CARRIES_GUIDE: bool = true;
    // The mode is a launch flag (`--permission-mode`, `--always-approve`); Grok has no runtime switch.
    const NO_MODE_SWITCH: &'static str = "Grok Build permission mode cannot be changed after session start";
    // The compact action sends the same command a person can type.
    const COMPACT: Option<&'static str> = Some("/compact");

    fn name(&self) -> &str {
        "Grok Build"
    }

    fn command(&self, bin: &Path, config: &SessionConfig) -> Command {
        let env = config.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect();
        agent_command(bin, &launch_args(config.permission_mode), &env)
    }

    fn initialized(&self, init: &InitializeResponse) {
        self.lock().catalog = init.meta.as_ref().and_then(|meta| meta.get("modelState")).map(catalog_models).unwrap_or_default();
    }

    /// Grok 2 takes Koko's guide as rules of its system prompt. On a prompt, its models can take the guide for
    /// instructions someone slipped into the message, and refuse them.
    fn system_prompt_meta(&self, init: &InitializeResponse, guide: &str) -> Option<Meta> {
        let version = init.meta.as_ref()?.get("agentVersion")?.as_str()?;
        let major: u64 = version.split('.').next()?.parse().ok()?;
        (major >= 2).then(|| Meta::from_iter([("rules".to_owned(), json!(guide))]))
    }

    /// Every setting of the picked model is written: a plain id would keep what the session had before.
    /// The effort follows the model, which resets it.
    fn config_selection(&self, model: Option<&str>, effort: Option<&str>, _options: &[SessionConfigOption]) -> Option<ConfigSelection> {
        let mut state = self.lock();
        state.model = model.map(str::to_owned);
        if state.catalog.is_empty() {
            return None;
        }
        let mut selection = ConfigSelection { writes: Vec::new(), model: model.map(str::to_owned) };
        let (base, picked) = model.map(parse_selector).unwrap_or_default();
        let entry = if model.is_some() { state.model_named(base) } else { state.current().map(|(model, _)| model) };
        if let Some(model) = model {
            let mut params: BTreeMap<String, String> =
                entry.into_iter().flat_map(|entry| &entry.parameters).map(|p| (p.id.clone(), p.default.clone())).collect();
            params.extend(picked);
            // An id Grok did not list (one of its flat ids, a custom model) goes as it is.
            selection.writes.push(("model".into(), if entry.is_some() { selector(base, &params) } else { model.to_owned() }));
        }
        let efforts = entry.map(|entry| entry.efforts.as_slice()).unwrap_or_default();
        let effort = effort.filter(|effort| efforts.iter().any(|known| known == effort));
        let effort = effort.or_else(|| entry.filter(|_| model.is_some()).and_then(|entry| entry.default_effort.as_deref()));
        if let Some(effort) = effort {
            selection.writes.push(("reasoning_effort".into(), effort.to_owned()));
        }
        Some(selection)
    }

    fn native_plan_mode(&self, modes: Option<&SessionModeState>) -> Option<&'static str> {
        modes?.available_modes.iter().any(|mode| &*mode.id.0 == "plan").then_some("plan")
    }

    // The permission mode is a launch flag; the session mode only says agent or plan.
    fn mode_after_plan(&self, _mode: PermissionMode, _modes: Option<&SessionModeState>) -> Option<&'static str> {
        Some("default")
    }

    fn interjection(&self, session_id: &str, id: &str, text: &str) -> Option<UntypedMessage> {
        UntypedMessage::new("_x.ai/interject", json!({ "sessionId": session_id, "text": text, "interjectionId": id })).ok()
    }

    fn child_task(&self, session_id: &str) -> Option<(String, Option<String>)> {
        self.lock().children.get(session_id).cloned()
    }

    fn notice_events(&self, method: &str, params: &Value) -> Vec<DriverEvent> {
        notice_events(&mut self.lock(), method, params)
    }

    fn prompt_context(&self, meta: Option<&Meta>) -> Option<ContextUsage> {
        let used_tokens = meta?.get("totalTokens")?.as_u64().filter(|tokens| *tokens > 0)?;
        let state = self.lock();
        let (model, params) = state.current()?;
        let window = params.get(CONTEXT).or_else(|| model.parameters.iter().find(|p| p.id == CONTEXT).map(|p| &p.default));
        let window_tokens = window.and_then(|tokens| tokens.parse().ok())?;
        Some(ContextUsage { used_tokens, window_tokens })
    }

    fn hides_tool(&self, meta: Option<&Meta>) -> bool {
        xai_tool_name(meta) == Some(TODO_TOOL)
    }

    fn tool_call(&self, call: &AcpToolCall) -> (String, Value) {
        let identity = self.tool_identity(&call.kind, &call.title, call.meta.as_ref(), call.raw_input.as_ref());
        if identity.name == SPAWN_TOOL {
            let asked = |key: &str| call.raw_input.as_ref().and_then(|input| input[key].as_str()).map(str::to_owned);
            self.lock().spawning.push(Spawning {
                tool_call_id: call.tool_call_id.to_string(),
                description: asked("description").unwrap_or_default(),
                prompt: asked("prompt"),
            });
        }
        match identity.mcp_arguments {
            Some(arguments) => (identity.name, arguments),
            None => {
                // A call starts titled with its tool's name; Grok's own label for the tool reads better.
                let label = call.meta.as_ref().and_then(|meta| meta.get("x.ai/tool")?.get("label")?.as_str());
                let title = label.filter(|_| call.title == identity.name).unwrap_or(&call.title);
                (identity.name, json!({ "title": title, "raw": call.raw_input.clone().map(readable_input) }))
            }
        }
    }

    fn startup_error(&self, step: Startup, detail: &str, stderr: &str) -> DriverError {
        DriverError::problem(startup_problem(step, detail, stderr))
    }

    fn exited_during_startup(&self, stderr: &std::sync::Mutex<String>) -> DriverError {
        startup_exit_error(stderr)
    }

    fn initialize_meta(&self) -> Option<Meta> {
        Some(initialize_meta())
    }

    fn blocks(&self, message: &UserMessage) -> Vec<ContentBlock> {
        prompt_blocks(message)
    }

    // Grok echoes this id in `prompt_complete` (T3 Code sends it the same way).
    fn prompt_meta(&self, prompt_id: &str) -> Option<Meta> {
        let mut meta = Meta::new();
        meta.insert("promptId".into(), json!(prompt_id));
        meta.insert("requestId".into(), json!(prompt_id));
        Some(meta)
    }

    fn completion(&self, method: &str, params: &Value) -> Option<PromptComplete> {
        prompt_complete(method, params)
    }

    fn recognizes_notice(&self, method: &str, _params: &Value) -> bool {
        // Grok's own notices: completion shapes `prompt_complete` filtered out (a background task's,
        // another prompt's), and what its own interface keeps up to date with.
        let method = method.trim_start_matches('_');
        method.starts_with("x.ai/mcp/")
            || matches!(
                method,
                "x.ai/session/prompt_complete"
                    | "x.ai/session_notification"
                    | "x.ai/session/update"
                    | "x.ai/session/interjection"
                    | "x.ai/session/steer_settled"
                    | "x.ai/sessions/changed"
                    | "x.ai/queue/changed"
                    | "x.ai/settings/update"
                    | "x.ai/announcements/update"
                    | "x.ai/models/update"
                    | "x.ai/mcp_initialized"
            )
    }

    fn turn_usage(&self, meta: Option<&Meta>) -> (Usage, Option<f64>) {
        turn_usage(meta)
    }

    fn prompt_failure(&self, error: &agent_client_protocol::Error) -> DriverEvent {
        prompt_failure(error)
    }

    fn tool_identity(&self, kind: &ToolKind, title: &str, meta: Option<&Meta>, raw_input: Option<&Value>) -> ToolIdentity {
        let name = tool_name(kind, title, meta);
        match mcp_call(&name, raw_input) {
            Some((name, arguments)) => ToolIdentity { name, mcp_arguments: Some(arguments) },
            None => ToolIdentity { name, mcp_arguments: None },
        }
    }

    fn tool_output(&self, status: Option<&str>, fields: ToolCallUpdateFields) -> (Value, bool) {
        let content = serde_json::to_value(&fields.content).unwrap_or(Value::Null);
        tool_output(status, fields.raw_output, content, fields.title)
    }

    fn auto_permission(&self, mode: PermissionMode, request: &RequestPermissionRequest, cwd: &Path) -> Option<RequestPermissionResponse> {
        auto_response(mode, &request.tool_call.fields, cwd, &request.options)
    }

    fn permission_answer(
        &self,
        options: &[PermissionOption],
        decision: Option<&ApprovalDecision>,
    ) -> (RequestPermissionResponse, Option<String>) {
        permission_response(options, decision)
    }

    fn extension_request(&self, method: &str, params: &Value) -> Option<Extension> {
        XaiRequest::parse(method, params).map(|ask| Extension::Ask(Box::new(ask)))
    }
}

/// `grok`'s arguments for a permission mode. `--permission-mode` on the command line overrides Grok's
/// own config, so Supervised never inherits an `always-approve` the user set there (T3 Code,
/// `grokAcpSpawnArgs`). A launch `acceptEdits` behaves like ask in `grok agent` (T3 Code), so Accept
/// edits launches as Supervised and Koko accepts the workspace edits itself.
pub(crate) fn launch_args(mode: PermissionMode) -> Vec<&'static str> {
    let mut args = vec!["--no-auto-update"];
    match mode {
        PermissionMode::FullAccess => args.extend(["agent", "--always-approve", "stdio"]),
        PermissionMode::Auto => args.extend(["--permission-mode", "auto", "agent", "stdio"]),
        PermissionMode::Supervised | PermissionMode::AcceptEdits => args.extend(["--permission-mode", "default", "agent", "stdio"]),
    }
    args
}

/// `initialize`'s `_meta`. A `generic` client (Grok's default) has Auto's refusals denied silently;
/// an `extension` client is asked, and gets no persistent command grants (T3 Code, `GROK_ACP_INITIALIZE_META`).
fn initialize_meta() -> Meta {
    let mut meta = Meta::new();
    meta.insert("clientType".into(), json!("extension"));
    meta
}

/// What Koko tells Grok for a decision (see [`acp::permission_response`]). Allow for this thread
/// takes `allow-edits-session` only; Grok's other allow-always options would save a project grant
/// that outlives the thread.
pub(crate) fn permission_response(
    options: &[PermissionOption],
    decision: Option<&ApprovalDecision>,
) -> (RequestPermissionResponse, Option<String>) {
    acp::permission_response("Grok Build", Some(ALLOW_EDITS_SESSION), options, decision)
}

/// The answer Koko sends without showing a card (see [`acp::auto_response`]).
pub(crate) fn auto_response(
    mode: PermissionMode,
    fields: &ToolCallUpdateFields,
    cwd: &Path,
    options: &[PermissionOption],
) -> Option<RequestPermissionResponse> {
    acp::auto_response(mode, fields, cwd, options, Some(ALLOW_EDITS_SESSION))
}

/// Grok's extension requests Koko answers (T3 Code, `XAiAskUserQuestionRequest`,
/// `XAiExitPlanModeRequest`). Both come plain or wrapped as `{method, params}`.
#[derive(Debug, Clone, PartialEq)]
enum XaiRequest {
    AskUserQuestion { tool_call_id: Option<String>, questions: Vec<Value> },
    ExitPlanMode { tool_call_id: Option<String>, plan: Option<String> },
}

impl XaiRequest {
    fn parse(method: &str, params: &Value) -> Option<Self> {
        let params = params.get("params").filter(|_| params.get("method").is_some()).unwrap_or(params);
        let tool_call_id = params.get("toolCallId").and_then(Value::as_str).map(str::to_owned);
        match method.trim_start_matches('_') {
            "x.ai/ask_user_question" => Some(Self::AskUserQuestion {
                tool_call_id,
                questions: params.get("questions").and_then(Value::as_array).cloned().unwrap_or_default(),
            }),
            "x.ai/exit_plan_mode" => Some(Self::ExitPlanMode {
                tool_call_id,
                plan: params
                    .get("planContent")
                    .and_then(Value::as_str)
                    .map(|plan| without_front_matter(plan).trim())
                    .filter(|plan| !plan.is_empty())
                    .map(str::to_owned),
            }),
            _ => None,
        }
    }
}

impl ExtensionAsk for XaiRequest {
    // Questions and plans always reach the user, whatever the permission mode.
    fn kind(&self) -> Ask {
        match self {
            Self::AskUserQuestion { .. } => Ask::Question,
            Self::ExitPlanMode { .. } => Ask::Plan,
        }
    }

    /// The card Koko shows: a question in the `AskUserQuestion` shape every client already reads, or
    /// the plan in the `ExitPlanMode` shape Claude's plan approvals use.
    fn card(&self, request_id: String) -> DriverEvent {
        match self {
            Self::AskUserQuestion { tool_call_id, questions } => {
                let questions: Vec<Value> = questions
                    .iter()
                    .filter_map(|question| {
                        let text = question.get("question").and_then(Value::as_str)?;
                        let options: Vec<Value> = question
                            .get("options")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|option| {
                                let label = option.get("label").and_then(Value::as_str)?;
                                let mut out = json!({ "label": label });
                                for key in ["description", "preview"] {
                                    if let Some(value) = option.get(key).and_then(Value::as_str) {
                                        out[key] = json!(value);
                                    }
                                }
                                Some(out)
                            })
                            .collect();
                        Some(json!({
                            "question": text,
                            "options": options,
                            "multiSelect": question.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                        }))
                    })
                    .collect();
                let summary =
                    questions.first().and_then(|question| question["question"].as_str()).unwrap_or("Answer Grok's question").to_string();
                DriverEvent::PermissionRequest {
                    request_id,
                    tool_call_id: tool_call_id.clone(),
                    tool_name: "AskUserQuestion".into(),
                    input: json!({ "questions": questions }),
                    summary,
                    suggestions: vec![],
                }
            }
            Self::ExitPlanMode { tool_call_id, plan } => DriverEvent::PermissionRequest {
                request_id,
                tool_call_id: tool_call_id.clone(),
                tool_name: "ExitPlanMode".into(),
                input: plan.as_ref().map(|plan| json!({ "plan": plan })).unwrap_or_else(|| json!({})),
                summary: "Start implementing this plan?".into(),
                suggestions: vec![],
            },
        }
    }

    /// Grok's response to the user's decision.
    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        match self {
            Self::AskUserQuestion { questions, .. } => match decision {
                Some(ApprovalDecision::Submit { response }) => xai_answers(questions, &response),
                _ => json!({ "outcome": "cancelled" }),
            },
            Self::ExitPlanMode { .. } => match decision {
                Some(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => json!({ "outcome": "approved" }),
                Some(ApprovalDecision::Deny { reason: Some(reason) }) if !reason.trim().is_empty() => {
                    json!({ "outcome": "request_changes", "feedback": reason.trim() })
                }
                _ => json!({
                    "outcome": "abandoned",
                    "feedback": "The user chose to keep planning. Stop here and wait for their feedback in a later message.",
                }),
            },
        }
    }
}

/// An `AskUserQuestion` answer (`{answers: {question: label | [labels]}, annotations}`) in xAI's shape:
/// `{outcome: "accepted", answers: {question: [labels]}, annotations: {question: {preview, notes}}}`.
/// Text that is not one of the question's options goes under "Other", with the text as a note (T3 Code,
/// `makeXAiAskUserQuestionResponse`).
fn xai_answers(questions: &[Value], response: &Value) -> Value {
    let mut answers = Map::new();
    let mut annotations = Map::new();
    for question in questions {
        let Some(text) = question.get("question").and_then(Value::as_str) else { continue };
        let values: Vec<String> = match response.pointer("/answers").and_then(|answers| answers.get(text)) {
            Some(Value::String(value)) => vec![value.clone()],
            Some(Value::Array(values)) => values.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            _ => Vec::new(),
        };
        let values: Vec<String> = values.into_iter().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty()).collect();
        if values.is_empty() {
            continue;
        }
        let labels: Vec<&str> =
            question.get("options").and_then(Value::as_array).into_iter().flatten().filter_map(|o| o.get("label")?.as_str()).collect();
        let (chosen, custom): (Vec<String>, Vec<String>) = values.into_iter().partition(|value| labels.contains(&value.as_str()));
        let mut note =
            response.pointer("/annotations").and_then(|notes| notes.get(text)).and_then(Value::as_object).cloned().unwrap_or_default();
        if !custom.is_empty() {
            let mut notes: Vec<String> = custom;
            if let Some(existing) = note.get("notes").and_then(Value::as_str) {
                notes.push(existing.to_owned());
            }
            note.insert("notes".into(), json!(notes.join("\n")));
        }
        answers.insert(text.to_owned(), json!(if chosen.is_empty() { vec!["Other".to_owned()] } else { chosen }));
        if !note.is_empty() {
            annotations.insert(text.to_owned(), Value::Object(note));
        }
    }
    let mut out = json!({ "outcome": "accepted", "answers": answers });
    if !annotations.is_empty() {
        out["annotations"] = Value::Object(annotations);
    }
    out
}

/// A plan without the YAML block Grok's plan files start with (its name, overview and to-dos).
fn without_front_matter(plan: &str) -> &str {
    let plan = plan.trim_start();
    let Some(rest) = plan.strip_prefix("---\n").or_else(|| plan.strip_prefix("---\r\n")) else { return plan };
    let mut at = 0;
    for line in rest.split_inclusive('\n') {
        at += line.len();
        if line.trim_end() == "---" {
            return &rest[at..];
        }
    }
    plan
}

/// What Grok's own session notices report: subagents starting and ending, a compaction, a settled steer.
fn notice_events(state: &mut GrokState, method: &str, params: &Value) -> Vec<DriverEvent> {
    let text = |value: &Value| value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let info = |text: &str| vec![DriverEvent::Notice { level: NoticeLevel::Info, text: text.into(), data: None }];
    match method.trim_start_matches('_') {
        "x.ai/session/steer_settled" => {
            let Some(steer_id) = text(&params["interjectionId"]) else { return Vec::new() };
            let outcome = if params["state"] == "delivered" { SteerOutcome::Delivered } else { SteerOutcome::RevertToFollowup };
            vec![DriverEvent::SteerSettled { steer_id, outcome }]
        }
        "x.ai/session_notification" | "x.ai/session/update" => {
            let update = &params["update"];
            match update["sessionUpdate"].as_str() {
                Some("subagent_spawned") => {
                    let Some(id) = text(&update["subagent_id"]) else { return Vec::new() };
                    let title = text(&update["description"]).unwrap_or_else(|| "Grok subagent".into());
                    // The notice does not name the call; its description does.
                    let call = state.spawning.iter().position(|call| call.description == title).map(|at| state.spawning.remove(at));
                    let (tool_call_id, prompt) = call.map(|call| (call.tool_call_id, call.prompt)).unzip();
                    let task_id = format!("{TASK_PREFIX}{id}");
                    let child = text(&update["child_session_id"]).unwrap_or_else(|| id.clone());
                    // A subagent started by a subagent belongs to that one.
                    let parent_id = text(&update["spawner_session_id"])
                        .or_else(|| text(&update["parent_session_id"]))
                        .and_then(|parent| state.children.get(&parent).map(|(task, _)| task.clone()));
                    state.children.insert(child.clone(), (task_id.clone(), tool_call_id.clone()));
                    vec![DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                        id: task_id,
                        kind: RuntimeTaskKind::Agent,
                        status: RuntimeTaskStatus::Running,
                        title: title.chars().take(160).collect(),
                        detail: prompt.flatten(),
                        provider_type: text(&update["subagent_type"]),
                        parent_id,
                        tool_call_id,
                        provider_thread_id: Some(child),
                        model: text(&params["_meta"]["x.ai/subagentModelName"]).or_else(|| text(&update["model"])),
                        effort: None,
                        backgrounded: false,
                        last_tool_name: None,
                        usage: None,
                        stats: RuntimeTaskStats::default(),
                        capabilities: RuntimeTaskCapabilities::default(),
                    })]
                }
                Some("subagent_finished") => {
                    let Some(id) = text(&update["subagent_id"]) else { return Vec::new() };
                    let status = match update["status"].as_str() {
                        Some("failed" | "error") => RuntimeTaskStatus::Failed,
                        Some("cancelled" | "canceled" | "killed") => RuntimeTaskStatus::Stopped,
                        _ => RuntimeTaskStatus::Completed,
                    };
                    let mut task = DriverRuntimeTaskUpdate::status(format!("{TASK_PREFIX}{id}"), status);
                    task.detail = text(&update["error"]).or_else(|| text(&update["output"]));
                    task.stats = Some(RuntimeTaskStats {
                        token_count: update["tokens_used"].as_u64().filter(|tokens| *tokens > 0),
                        tool_uses: update["tool_calls"].as_u64(),
                        duration_ms: update["duration_ms"].as_u64(),
                        ..Default::default()
                    });
                    vec![DriverEvent::RuntimeTaskCompleted(task)]
                }
                Some("auto_compact_started") => info("Grok Build is compacting the conversation"),
                Some("auto_compact_completed") => info("Grok Build compacted the conversation"),
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// Grok said a prompt finished without answering `session/prompt` (T3 Code, `xaiAcpExtension.ts`):
/// `x.ai/session/prompt_complete {sessionId, promptId, stopReason, agentResult}`, or a `turn_completed`
/// update on `x.ai/session_notification`. A background wake (`task-completed-…`) is not a prompt.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PromptComplete {
    prompt_id: Option<String>,
    stop_reason: Option<String>,
    agent_result: Option<Value>,
}

impl acp::Completion for PromptComplete {
    fn prompt_id(&self) -> Option<&str> {
        self.prompt_id.as_deref()
    }

    fn event(&self, duration_ms: u64) -> DriverEvent {
        completion_event(self, duration_ms)
    }
}

fn prompt_complete(method: &str, params: &Value) -> Option<PromptComplete> {
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    match method.trim_start_matches('_') {
        "x.ai/session/prompt_complete" => Some(PromptComplete {
            prompt_id: text(params.get("promptId")),
            stop_reason: text(params.get("stopReason")),
            agent_result: params.get("agentResult").filter(|value| !value.is_null()).cloned(),
        }),
        "x.ai/session_notification" | "x.ai/session/update" => {
            let update = params.get("update")?;
            if update.get("sessionUpdate").and_then(Value::as_str) != Some("turn_completed") {
                return None;
            }
            // Only a turn that names its prompt: background completions and other turns do not settle ours.
            let prompt_id = text(update.get("prompt_id")).or_else(|| text(update.get("promptId")))?;
            if prompt_id.starts_with("task-completed-") {
                return None;
            }
            Some(PromptComplete {
                prompt_id: Some(prompt_id),
                stop_reason: text(update.get("stop_reason")).or_else(|| text(update.get("stopReason"))),
                agent_result: update.get("agent_result").filter(|value| !value.is_null()).cloned(),
            })
        }
        _ => None,
    }
}

/// Grok's `agentResult` as the words for a failed turn, and all of it for details. A result that isn't
/// text is JSON: its `message` (or `error`) string is the words when it has one.
fn agent_result_text(result: Option<&Value>) -> (Option<String>, Option<String>) {
    let plain = |text: &str| Some(text.trim().to_owned()).filter(|text| !text.is_empty());
    match result {
        None => (None, None),
        Some(Value::String(text)) => (plain(text), plain(text)),
        Some(other) => {
            let message = ["/message", "/error", "/error/message", "/detail"]
                .iter()
                .find_map(|pointer| other.pointer(pointer).and_then(Value::as_str))
                .and_then(plain);
            (message, Some(other.to_string()))
        }
    }
}

/// The turn's end from Grok's own completion notice.
fn completion_event(complete: &PromptComplete, duration_ms: u64) -> DriverEvent {
    let (words, detail) = agent_result_text(complete.agent_result.as_ref());
    let stop = match complete.stop_reason.as_deref() {
        Some("rate_limit") => {
            let error = words.unwrap_or_else(|| "Grok Build reached its usage limit.".into());
            let problem = crate::failure::rate_limited_problem(ProviderKind::GrokBuild, detail.as_deref().unwrap_or(&error));
            return DriverEvent::TurnFailed { error, problem: Some(problem), accounting: None };
        }
        Some("error") => {
            let error = words.unwrap_or_else(|| "Grok Build ended the turn with an error.".into());
            let detail = detail.unwrap_or_else(|| "x.ai/session/prompt_complete: stopReason \"error\" without an agentResult".into());
            let problem = compact_unsupported_problem(&detail)
                .or_else(|| crate::failure::classify(ProviderKind::GrokBuild, &detail))
                .unwrap_or_else(|| {
                    Problem::new(ProblemKind::Internal, detail)
                        .with_subject("grok")
                        .with_copy(
                            "Grok Build ended the turn with an error",
                            "Send your message again. If it keeps happening, copy the details and report them.",
                        )
                        .with_action(ProblemAction::retry("Try again"))
                });
            return DriverEvent::TurnFailed { error, problem: Some(problem), accounting: None };
        }
        Some("cancelled") => StopReason::Interrupted,
        Some("max_tokens" | "max_turn_requests") => StopReason::MaxTurns,
        _ => StopReason::Completed,
    };
    DriverEvent::TurnCompleted {
        stop_reason: stop,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms,
        anchors: Default::default(),
        partial: false,
    }
}

fn usage_limit_failure(error: String) -> DriverEvent {
    let problem = Some(crate::failure::rate_limited_problem(ProviderKind::GrokBuild, &error));
    DriverEvent::TurnFailed { error, problem, accounting: None }
}

/// A Grok build without the compact command says so in its failure text. Name
/// the fix instead of leaving the generic unsupported line.
fn compact_unsupported_problem(detail: &str) -> Option<Problem> {
    let lower = detail.to_ascii_lowercase();
    let names_compact = lower.contains("compact");
    let unsupported = ["unknown command", "unrecognized command", "no such command", "command not found", "not supported", "unsupported"]
        .iter()
        .any(|needle| lower.contains(needle));
    if !names_compact || !unsupported {
        return None;
    }
    Some(
        Problem::new(ProblemKind::UpdateNeeded, detail)
            .with_subject("grok")
            .with_copy(
                "Update Grok Build",
                "This Grok Build does not support the compact command. Update Grok Build, then restart this session and compact again.",
            )
            .with_action(ProblemAction::new("update_agent", "Update Grok Build").with_params(json!({ "provider": "grok" }))),
    )
}

/// A failed `session/prompt`: `-32003` is a usage limit whatever its text says.
fn prompt_failure(error: &agent_client_protocol::Error) -> DriverEvent {
    if i32::from(error.code) == RATE_LIMITED {
        return usage_limit_failure(error.to_string());
    }
    let error = error.to_string();
    if let Some(problem) = compact_unsupported_problem(&error) {
        return DriverEvent::TurnFailed { error, problem: Some(problem), accounting: None };
    }
    DriverEvent::turn_failed(ProviderKind::GrokBuild, error)
}

/// What a failed start means: an outdated `grok`, a cause `failure::classify` names (signed out, offline,
/// a usage limit), or else the step that failed. `detail` is the technical text, kept for Show details.
/// Only `grok`'s own `stderr` while it launches or initializes can say it rejected an option: an error a
/// later request answers with (`session/new`, `session/load`) is about that request, whatever its words.
fn startup_problem(step: Startup, detail: &str, stderr: &str) -> Problem {
    let kind = ProviderKind::GrokBuild;
    if matches!(step, Startup::Launch | Startup::Initialize) && rejects_arguments(stderr) {
        return crate::failure::update_needed_problem(kind, detail);
    }
    if let Some(problem) = crate::failure::classify(kind, detail) {
        return problem;
    }
    const CHECK: &str = "Check that Grok Build is signed in (run `grok login`), then try again.";
    let (title, hint) = match step {
        Startup::Launch => ("Grok Build quit while starting", CHECK),
        Startup::Initialize => ("Grok Build didn't start", CHECK),
        Startup::NewSession => ("Grok Build couldn't start a conversation", CHECK),
        Startup::Resume => ("Grok Build couldn't reopen this conversation", "Try again, or start a new thread if it keeps happening."),
        Startup::ResumeTimedOut => (
            "Grok Build didn't reopen this conversation",
            "It didn't answer in time. Try again, or start a new thread if it keeps happening.",
        ),
    };
    Problem::new(ProblemKind::Internal, detail).with_subject("grok").with_copy(title, hint).with_action(ProblemAction::retry("Try again"))
}

/// `grok` quit before the session was bound; its stderr says why.
fn startup_exit_error(tail: &std::sync::Mutex<String>) -> DriverError {
    let stderr = stderr_text(tail);
    let detail = if stderr.is_empty() {
        "grok agent exited during startup".to_string()
    } else {
        format!("grok agent exited during startup: {stderr}")
    };
    DriverError::problem(startup_problem(Startup::Launch, &detail, &stderr))
}

/// The tool's name: Grok's own (`_meta["x.ai/tool"].name`, e.g. `read_file`), else the ACP kind
/// (when it says something), else the call's title.
fn tool_name(kind: &ToolKind, title: &str, meta: Option<&Meta>) -> String {
    if let Some(name) = xai_tool_name(meta) {
        return name.to_string();
    }
    let kind = serde_json::to_value(kind).ok().and_then(|kind| kind.as_str().map(str::to_string));
    if let Some(kind) = kind.filter(|kind| kind != "other") {
        return kind;
    }
    let title = title.trim();
    if title.is_empty() { "other".into() } else { title.to_string() }
}

/// A tool's input with the paths Grok names its own way under the names other harnesses use, beside Grok's.
fn readable_input(mut input: Value) -> Value {
    if let Some(input) = input.as_object_mut() {
        for (grok, common) in [("target_file", "file_path"), ("target_directory", "path")] {
            if let Some(path) = input.get(grok).cloned() {
                input.entry(common).or_insert(path);
            }
        }
    }
    input
}

/// Grok runs every MCP tool through its `use_tool` built-in with `{tool_name: "<server>__<tool>",
/// tool_input}` (T3 Code, 3c9a54979a). Such a call is the MCP tool itself: `mcp__<server>__<tool>`,
/// with the tool's own arguments.
fn mcp_call(name: &str, raw_input: Option<&Value>) -> Option<(String, Value)> {
    if name != "use_tool" {
        return None;
    }
    let raw = raw_input?;
    let full = raw.get("tool_name").and_then(Value::as_str)?.trim();
    let (server, tool) = full.split_once("__").filter(|(server, tool)| !server.is_empty() && !tool.is_empty())?;
    let arguments = raw.get("tool_input").filter(|input| input.is_object()).cloned().unwrap_or_else(|| json!({}));
    Some((format!("mcp__{server}__{tool}"), arguments))
}

/// What a finished tool call reports. Grok wraps an MCP result as `{type: "MCP", output: {OkayOutput}
/// | {Error}}` (T3 Code); that becomes the MCP result shape other harnesses send, `{content: [{type:
/// "text", text}]}`, failed when it was an `Error`.
fn tool_output(status: Option<&str>, raw_output: Option<Value>, content: Value, title: Option<String>) -> (Value, bool) {
    let failed = status == Some("failed");
    let mcp = raw_output.as_ref().filter(|raw| raw.get("type").and_then(Value::as_str) == Some("MCP")).and_then(|raw| raw.get("output"));
    if let Some(output) = mcp {
        let (text, is_error) = match (output.get("OkayOutput").and_then(Value::as_str), output.get("Error").and_then(Value::as_str)) {
            (_, Some(error)) => (Some(error), true),
            (Some(okay), None) => (Some(okay), false),
            _ => (None, false),
        };
        if let Some(text) = text {
            let raw = json!({ "content": [{ "type": "text", "text": text }], "isError": is_error });
            return (json!({ "status": status, "raw": raw, "content": raw["content"], "title": title }), failed || is_error);
        }
    }
    (json!({ "status": status, "raw": raw_output, "content": content, "title": title }), failed)
}

/// A user message as ACP blocks. Text parts run together into one text block; an image is its own
/// image block (`grok` 1.0.92 advertises `promptCapabilities.image`, and T3 Code found Grok takes images
/// even where it says otherwise). A skill is Grok's own `/name` command, which Grok expands only at the
/// start of a prompt.
fn prompt_blocks(message: &UserMessage) -> Vec<ContentBlock> {
    acp::merge_text_blocks(acp::prompt_blocks(message))
}

/// One tick of `costUsdTicks` is 1e-10 USD.
const USD_PER_TICK: f64 = 1e-10;

/// A turn's tokens and cost from the prompt response's `_meta`. Basis: input
/// includes cache reads and writes, so `input_tokens` is taken as reported
/// and the store reduces it to fresh input, for old rows too.
fn turn_usage(meta: Option<&Meta>) -> (Usage, Option<f64>) {
    let Some(meta) = meta else { return (Usage::default(), None) };
    let usage = meta.get("usage").and_then(Value::as_object);
    let tokens = |keys: &[&str]| usage.and_then(|usage| keys.iter().find_map(|key| usage.get(*key)).and_then(Value::as_u64)).unwrap_or(0);
    let ticks = usage
        .and_then(|usage| usage.get("costUsdTicks"))
        .or_else(|| meta.get("costUsdTicks"))
        .and_then(|ticks| ticks.as_f64().or_else(|| ticks.as_str().and_then(|ticks| ticks.parse().ok())));
    (
        Usage {
            input_tokens: tokens(&["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]),
            output_tokens: tokens(&["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]),
            cache_read_tokens: tokens(&["cachedReadTokens", "cachedInputTokens", "cache_read_tokens", "cachedTokens", "cached_tokens"]),
            cache_write_tokens: tokens(&["cachedWriteTokens", "cacheWriteTokens", "cache_write_tokens", "cacheCreationTokens"]),
            ..Usage::default()
        },
        ticks.map(|ticks| ticks * USD_PER_TICK),
    )
}

#[cfg(test)]
mod grok_meta_tests {
    use super::*;
    use crate::acp::{STDERR_TAIL_BYTES, fail_startup, prompt_with_guide, remember_stderr};
    use tokio::sync::oneshot;

    fn meta(value: Value) -> Meta {
        value.as_object().cloned().expect("an object")
    }

    #[test]
    fn tool_name_prefers_xai_meta_then_kind_then_title() {
        let named = meta(json!({ "x.ai/tool": { "name": "read_file" } }));
        assert_eq!(tool_name(&ToolKind::Other, "Read Cargo.toml", Some(&named)), "read_file");
        assert_eq!(tool_name(&ToolKind::Read, "Read Cargo.toml", Some(&named)), "read_file");
        // No usable name in the metadata: the ACP kind says what it is.
        let blank = meta(json!({ "x.ai/tool": { "name": " " } }));
        assert_eq!(tool_name(&ToolKind::Execute, "ls", Some(&blank)), "execute");
        assert_eq!(tool_name(&ToolKind::SwitchMode, "Plan", None), "switch_mode");
        // An `other` kind says nothing, so the title does.
        assert_eq!(tool_name(&ToolKind::Other, "  List crates ", None), "List crates");
        assert_eq!(tool_name(&ToolKind::Other, "", None), "other");
    }

    #[test]
    fn turn_usage_reads_meta_usage_and_cost() {
        let reported = meta(json!({
            "usage": { "inputTokens": 36893, "outputTokens": 267, "cachedReadTokens": 30000, "costUsdTicks": 155000000 }
        }));
        let (usage, cost) = turn_usage(Some(&reported));
        assert_eq!(
            usage,
            Usage { input_tokens: 36893, output_tokens: 267, cache_read_tokens: 30000, cache_write_tokens: 0, ..Usage::default() },
            "input is kept as reported: it already includes the cached reads and writes"
        );
        assert!((cost.unwrap() - 0.0155).abs() < 1e-12, "{cost:?}");

        // The cost may sit beside the usage block.
        let beside = meta(json!({ "usage": { "inputTokens": 5, "outputTokens": 2 }, "costUsdTicks": 10_000_000_000u64 }));
        let (usage, cost) = turn_usage(Some(&beside));
        assert_eq!((usage.input_tokens, usage.output_tokens), (5, 2));
        assert!((cost.unwrap() - 1.0).abs() < 1e-9);

        // Nothing reported: zero tokens and no cost, not a made-up one.
        assert_eq!(turn_usage(None), (Usage::default(), None));
        assert_eq!(turn_usage(Some(&meta(json!({})))), (Usage::default(), None));
    }

    #[test]
    fn models_parse_with_markers_and_descriptions_and_skip_headings() {
        let models = parse_models(
            "Available models:\n\nMODEL  CONTEXT\n-----\ngrok-4  (default)  Flagship reasoning model\n* grok-code-fast-1\n  grok-build - Agentic coding\n# comment\n",
        );
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["grok-4", "grok-code-fast-1", "grok-build"]);
        assert_eq!(models[0].description.as_deref(), Some("(default)  Flagship reasoning model"));
        assert!(models[0].is_default && models[1].is_default && models[2].is_default);
        assert_eq!(models[2].description.as_deref(), Some("Agentic coding"));
        assert!(parse_models("").is_empty());
    }

    /// Trimmed from a signed-in `grok` 2.0.25's `initialize`.
    fn catalog() -> Vec<ProviderModel> {
        let effort = |id: &str, default: bool| json!({ "id": id, "value": id, "label": id, "default": default });
        let speed = json!([{ "id": "fast", "name": "Speed", "kind": "boolean", "currentValue": "false",
            "values": [{ "value": "false", "name": "Standard" }, { "value": "true", "name": "Fast" }] }]);
        catalog_models(&json!({
            "currentModelId": "grok-4.7",
            "availableModels": [
                { "modelId": "default", "name": "Auto", "description": "Balanced quality and speed", "_meta": { "totalContextTokens": 256000 } },
                { "modelId": "grok-4.7", "name": "Grok 4.7", "_meta": { "totalContextTokens": 256000, "contextWindows": [256000, 500000],
                    "reasoningEfforts": [effort("low", false), effort("high", true)], "modelOptions": speed } },
                { "modelId": "composer-2.5", "name": "Composer 2.5", "_meta": { "totalContextTokens": 200000, "modelOptions": speed } },
                { "modelId": "claude-opus-5-6", "name": "Claude Opus 5.6", "_meta": { "totalContextTokens": 300000,
                    "contextWindows": [300000, 1000000], "reasoningEfforts": [effort("high", true), effort("max", false)] } },
            ],
        }))
    }

    #[test]
    fn the_catalog_has_names_efforts_and_one_row_per_model() {
        let models = catalog();
        let names: Vec<_> = models.iter().map(|model| model.display_name.as_str()).collect();
        assert_eq!(names, ["Auto", "Grok 4.7", "Composer 2.5", "Claude Opus 5.6"]);
        let grok = &models[1];
        assert_eq!((grok.efforts.join(" ").as_str(), grok.default_effort.as_deref(), grok.is_default), ("low high", Some("high"), true));
        let labels: Vec<_> = grok.parameters.iter().map(|parameter| parameter.label.as_str()).collect();
        assert_eq!(labels, ["Context", "Speed"]);
        assert_eq!(grok.parameters[0].values.iter().map(|value| value.label.as_str()).collect::<Vec<_>>(), ["256K", "500K"]);
        // The default combination is the plain id, so a saved `grok-4.7` keeps meaning it.
        let ids: Vec<_> = grok.variants.iter().map(|variant| variant.id.as_str()).collect();
        assert_eq!(ids, ["grok-4.7", "grok-4.7[fast=true]", "grok-4.7[context=500000]", "grok-4.7[context=500000,fast=true]"]);
        assert!(models[0].variants.is_empty() && models[0].efforts.is_empty() && models[0].efforts_reported);
        assert_eq!(window_label(1_048_576), "1048K");
        assert_eq!(window_label(1_000_000), "1M");
    }

    #[test]
    fn a_pick_writes_every_setting_so_none_lingers_from_before() {
        let grok = Grok::default();
        grok.lock().catalog = catalog();
        let writes = |model: Option<&str>, effort: Option<&str>| {
            let selection = grok.config_selection(model, effort, &[]).unwrap();
            assert_eq!(selection.model.as_deref(), model, "the pick is reported as it was made");
            selection.writes.into_iter().map(|(id, value)| format!("{id}={value}")).collect::<Vec<_>>()
        };
        assert_eq!(writes(Some("grok-4.7"), Some("low")), ["model=grok-4.7[context=256000,fast=false]", "reasoning_effort=low"]);
        assert_eq!(
            writes(Some("grok-4.7[context=500000,fast=true]"), None),
            ["model=grok-4.7[context=500000,fast=true]", "reasoning_effort=high"],
            "no effort picked is the model's own default"
        );
        // An effort the model lacks is not sent, nor any for a model without efforts.
        assert_eq!(writes(Some("claude-opus-5-6"), Some("low")), ["model=claude-opus-5-6[context=300000]", "reasoning_effort=high"]);
        assert_eq!(writes(Some("composer-2.5"), Some("high")), ["model=composer-2.5[fast=false]"]);
        // Grok takes ids it does not list; they go as they are.
        assert_eq!(writes(Some("grok-4.7-high-fast"), None), ["model=grok-4.7-high-fast"]);
        // Grok's default model still takes a picked effort.
        assert_eq!(writes(None, Some("low")), ["reasoning_effort=low"]);
        assert!(writes(None, None).is_empty());
        // An older `grok` without a catalog keeps the plain option writes.
        assert!(Grok::default().config_selection(Some("grok-4"), None, &[]).is_none());
    }

    #[test]
    fn the_context_meter_reads_against_the_picked_window() {
        let grok = Grok::default();
        grok.lock().catalog = catalog();
        let used = meta(json!({ "totalTokens": 24210 }));
        let window = |model: Option<&str>| {
            grok.config_selection(model, None, &[]);
            grok.prompt_context(Some(&used)).map(|context| (context.used_tokens, context.window_tokens))
        };
        assert_eq!(window(None), Some((24210, 256_000)));
        assert_eq!(window(Some("grok-4.7[context=500000]")), Some((24210, 500_000)));
        assert_eq!(window(Some("something-else")), None, "an unknown model has no window to show");
        assert!(grok.prompt_context(None).is_none());
    }

    #[test]
    fn a_cursor_pick_becomes_the_same_model_in_groks_list() {
        use base64::Engine;
        let models = catalog();
        let pick = |selection: Value| {
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(selection.to_string());
            from_cursor_model(&format!("cursor-model:{encoded}"), &models)
        };
        assert_eq!(pick(json!({ "id": "grok-4.7", "params": [] })).as_deref(), Some("grok-4.7"));
        let fast = json!({ "id": "grok-4.7", "params": [{ "id": "fast", "value": "true" }, { "id": "context", "value": "500k" }] });
        assert_eq!(pick(fast).as_deref(), Some("grok-4.7[context=500000,fast=true]"));
        // A setting Grok doesn't offer falls back to the model itself; a model it doesn't list is not replaced.
        assert_eq!(pick(json!({ "id": "grok-4.7", "params": [{ "id": "context", "value": "2m" }] })).as_deref(), Some("grok-4.7"));
        assert_eq!(pick(json!({ "id": "gone-1", "params": [] })), None);
        assert_eq!(from_cursor_model("composer-2.5", &models).as_deref(), Some("composer-2.5"));
        assert_eq!(from_cursor_model("cursor-model:not-base64!!", &models), None);
    }

    #[test]
    fn a_subagent_is_a_task_of_the_call_that_started_it() {
        let grok = Grok::default();
        let call: AcpToolCall = serde_json::from_value(json!({
            "toolCallId": "call-1", "title": "spawn_subagent",
            "rawInput": { "prompt": "Read x.txt", "description": "Read a file" },
            "_meta": { "x.ai/tool": { "name": "spawn_subagent", "kind": "task" } },
        }))
        .unwrap();
        grok.tool_call(&call);
        let notice = |update: Value| {
            let params = json!({ "sessionId": "root", "update": update, "_meta": { "x.ai/subagentModelName": "Composer 2.5 Fast" } });
            grok.notice_events("_x.ai/session_notification", &params)
        };
        let started = notice(json!({ "sessionUpdate": "subagent_spawned", "subagent_id": "a1", "parent_session_id": "root",
            "child_session_id": "a1", "subagent_type": "general-purpose", "description": "Read a file", "model": "composer-2.5-fast" }));
        let [DriverEvent::RuntimeTaskStarted(task)] = started.as_slice() else { panic!("{started:?}") };
        assert_eq!((task.id.as_str(), task.title.as_str(), task.detail.as_deref()), ("grok:a1", "Read a file", Some("Read x.txt")));
        assert_eq!((task.tool_call_id.as_deref(), task.model.as_deref()), (Some("call-1"), Some("Composer 2.5 Fast")));
        assert_eq!(grok.child_task("a1"), Some(("grok:a1".into(), Some("call-1".into()))));
        assert_eq!(grok.child_task("root"), None, "the reply's own updates stay the reply's");

        // What the subagent streams is its own, under ids that never meet the reply's.
        let mut ids = Default::default();
        let mut child = |update: Value| {
            let update = serde_json::from_value(update).unwrap();
            acp::child_events(&grok, &mut ids, "a1", "grok:a1".into(), Some("call-1".into()), update)
        };
        let text = child(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "alpha" } }));
        let [DriverEvent::TextDelta { message_id, origin, delta }] = text.as_slice() else { panic!("{text:?}") };
        assert_eq!((message_id.as_str(), delta.as_str()), ("a1:m1", "alpha"));
        assert_eq!(*origin, EventOrigin::Agent { task_id: "grok:a1".into(), provider_thread_id: Some("a1".into()) });
        let tool = child(
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "read_file", "rawInput": { "target_file": "x.txt" } }),
        );
        let [DriverEvent::ToolStarted(tool)] = tool.as_slice() else { panic!("{tool:?}") };
        assert_eq!((tool.id.as_str(), tool.parent_id.as_deref()), ("a1:t1", Some("call-1")));
        assert!(child(json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Read x.txt" } })).is_empty());

        let ended = notice(json!({ "sessionUpdate": "subagent_finished", "subagent_id": "a1", "status": "completed", "tool_calls": 3,
            "duration_ms": 13803, "tokens_used": 0, "output": "alpha" }));
        let [DriverEvent::RuntimeTaskCompleted(task)] = ended.as_slice() else { panic!("{ended:?}") };
        assert_eq!((task.id.as_str(), task.status, task.detail.as_deref()), ("grok:a1", Some(RuntimeTaskStatus::Completed), Some("alpha")));
        let stats = task.stats.as_ref().unwrap();
        assert_eq!((stats.tool_uses, stats.token_count), (Some(3), None), "zero tokens is not reported, not a measured zero");
    }

    #[test]
    fn a_tool_call_reads_like_other_harnesses() {
        let call = |value: Value| Grok::default().tool_call(&serde_json::from_value(value).unwrap());
        let read = call(json!({ "toolCallId": "1", "title": "read_file", "rawInput": { "target_file": "/w/a.rs" },
            "_meta": { "x.ai/tool": { "name": "read_file", "label": "Read" } } }));
        let raw = json!({ "target_file": "/w/a.rs", "file_path": "/w/a.rs" });
        assert_eq!(read, ("read_file".into(), json!({ "title": "Read", "raw": raw })));
        // A title of its own stays.
        let run = call(json!({ "toolCallId": "2", "title": "Execute `ls`", "rawInput": { "command": "ls" },
            "_meta": { "x.ai/tool": { "name": "run_terminal_command", "label": "Run Command" } } }));
        assert_eq!(run.1, json!({ "title": "Execute `ls`", "raw": { "command": "ls" } }));
    }

    #[test]
    fn a_steer_settles_as_grok_says() {
        let grok = Grok::default();
        let settle = |state: &str| {
            let params = json!({ "sessionId": "root", "interjectionId": "m1", "state": state });
            match grok.notice_events("_x.ai/session/steer_settled", &params).as_slice() {
                [DriverEvent::SteerSettled { steer_id, outcome }] => (steer_id.clone(), *outcome),
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(settle("delivered"), ("m1".into(), SteerOutcome::Delivered));
        assert_eq!(settle("dropped"), ("m1".into(), SteerOutcome::RevertToFollowup), "a message Grok dropped is sent as a follow-up");
    }

    #[test]
    fn a_plan_is_shown_without_its_front_matter() {
        assert_eq!(without_front_matter("---\nname: X\ntodos:\n  - id: a\n---\n\n# Plan\n---\nend").trim(), "# Plan\n---\nend");
        assert_eq!(without_front_matter("# Plan\n1. Ship it"), "# Plan\n1. Ship it");
        assert_eq!(without_front_matter("---\nnever closed"), "---\nnever closed");
    }

    #[test]
    fn plan_usage_reads_the_period_and_its_reset() {
        let usage =
            json!({ "status": "ok", "plan": "Premium", "period": "weekly", "usedPercent": 4.5, "resetsAt": "2027-01-01T11:39:40Z" });
        let (limits, plan) = parse_usage(&usage).unwrap();
        assert_eq!((limits[0].name.as_str(), limits[0].used_percent, limits[0].window_minutes), ("Weekly", 4.5, Some(10080)));
        assert_eq!((limits[0].resets_at, plan.as_deref()), (Some(1_798_803_580), Some("Premium")));
        assert!(parse_usage(&json!({ "status": "signed_out" })).is_none());
    }

    #[test]
    fn the_guide_rides_on_the_first_ordinary_prompt_only() {
        let mut guide = Some("# Working in Koko".to_string());
        // A slash command keeps the start of its prompt and leaves the guide for later.
        assert_eq!(prompt_with_guide(&mut guide, "/compact".into()), ("/compact".into(), None));
        assert!(guide.is_some());

        let (first, carried) = prompt_with_guide(&mut guide, "Hello".into());
        assert_eq!(carried.as_deref(), Some("# Working in Koko"));
        assert!(first.starts_with("<koko_instructions>\n# Working in Koko\n</koko_instructions>\n\n"), "{first}");
        assert!(first.ends_with("Hello"));
        assert_eq!(crate::cursor::without_guide(&first), "Hello");

        // Sent once: the next prompt is the user's own text.
        assert_eq!(prompt_with_guide(&mut guide, "Again".into()), ("Again".into(), None));
    }

    #[test]
    fn a_failed_start_reaches_the_caller_and_stderr_explains_an_early_exit() {
        let (tx, mut rx) = oneshot::channel::<Result<String>>();
        let mut bound = Some(tx);
        let _ = fail_startup(&mut bound, startup_problem(Startup::NewSession, "session/new: Internal error: boom", ""));
        assert!(bound.is_none());
        let Ok(Err(error)) = rx.try_recv() else { panic!("expected the startup error") };
        assert_eq!(error.to_string(), "session/new: Internal error: boom", "the error's text is the technical detail");
        let problem = crate::failure::classify_error(ProviderKind::GrokBuild, &error).expect("a worded problem");
        assert_eq!(problem.title.as_deref(), Some("Grok Build couldn't start a conversation"));

        let tail = std::sync::Mutex::new(String::new());
        assert_eq!(startup_exit_error(&tail).to_string(), "grok agent exited during startup");
        for line in 0..100 {
            remember_stderr(&tail, &format!("error line {line}"));
        }
        let message = startup_exit_error(&tail).to_string();
        assert!(message.contains("error line 99") && !message.contains("error line 0\n"), "{message}");
        assert!(tail.lock().unwrap().len() <= STDERR_TAIL_BYTES);
    }
}

#[cfg(test)]
#[path = "grok_tests.rs"]
mod grok_tests;
