//! pi and Oh My Pi (omp) driver: JSONL RPC over stdio (`--mode rpc`).
//!
//! omp is a fork of pi with a superset protocol, so one module drives both
//! with a `Flavor` switch. Differences that matter here: omp announces itself
//! with a `ready` frame and supports chunked frames after protocol
//! negotiation; omp has built-in approval tiers surfaced as `select` UI
//! requests, while pi uses Koko's bundled blocking tool hook; pi signals run
//! completion with `agent_settled`, omp with `agent_end.isTerminal`.

use koko_protocol::process::NoWindow;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine;
use koko_protocol::*;
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use crate::binary::{at_least, resolve, version_of};
use crate::ndjson::NdjsonChild;
use crate::{
    AgentDriver, AgentSession, DriverError, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, ProbeContext, Result, SessionConfig,
    SpawnedSession,
};

pub(crate) mod extension;
#[cfg(test)]
mod lifecycle_tests;
mod models;
#[cfg(test)]
mod ui_tests;

const MODEL_DISCOVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
const MAX_TOOL_PREVIEW_BYTES: usize = 128 * 1024;
const MAX_ACTIVE_TOOLS: usize = 256;
const MAX_PENDING_APPROVALS: usize = 64;
/// The longest a prompt waits for Pi to finish compacting before it is sent anyway.
const COMPACTION_WAIT: std::time::Duration = std::time::Duration::from_secs(600);
/// What Pi answers to a prompt that races a compaction it already started.
const COMPACTING_PROMPT_REJECTION: &str = "Cannot submit a prompt while compaction is in progress";
/// Largest text of a cleared message that a notice repeats, and how many messages it lists.
const MAX_CLEARED_TEXT_CHARS: usize = 500;
const MAX_CLEARED_MESSAGES: usize = 5;
/// How much of the end of a steer is kept to recognise Pi's expanded copy of it.
const MAX_STEER_TAIL_CHARS: usize = 512;
/// The key of a notice's `data` that says Pi moved the thread to another session
/// (`{ "from": <session id>, "to": <session id> }`); the daemon reads it.
pub const SESSION_SWITCH_KEY: &str = "piSessionSwitch";
/// What a rewind to a turn of an earlier Pi session says.
pub const REWIND_ACROSS_SESSIONS: &str = "This turn is from an earlier Pi session. Start a new thread from here instead.";
/// Steers a turn remembers (their own text, before Pi expands anything) for the Stop notice.
const MAX_STEER_LOG: usize = 32;

fn configured_app_tool_names(bridge: Option<&crate::NativeToolBridge>) -> HashSet<String> {
    bridge
        .map(|bridge| {
            bridge.tools().filter(|tool| extension::APP_TOOL_NAMES.contains(&tool.name.as_str())).map(|tool| tool.name.clone()).collect()
        })
        .unwrap_or_else(|| extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flavor {
    Pi,
    Omp,
}

pub struct PiDriver {
    flavor: Flavor,
}

impl PiDriver {
    pub fn pi() -> Self {
        Self { flavor: Flavor::Pi }
    }
    pub fn omp() -> Self {
        Self { flavor: Flavor::Omp }
    }
    fn kind_of(flavor: Flavor) -> ProviderKind {
        match flavor {
            Flavor::Pi => ProviderKind::Pi,
            Flavor::Omp => ProviderKind::Omp,
        }
    }
    fn min_version(flavor: Flavor) -> (u64, u64, u64) {
        match flavor {
            Flavor::Pi => (0, 80, 5),
            Flavor::Omp => (18, 0, 0),
        }
    }

    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let kind = self.kind();
        let mut status = ProviderStatus {
            kind,
            display_name: kind.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: vec![PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::FullAccess],
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };
        let bin = match resolve(kind, context.binary.as_ref()) {
            Ok(b) => b,
            Err(e) => {
                let hint = match self.flavor {
                    Flavor::Pi => "npm install -g @earendil-works/pi-coding-agent",
                    Flavor::Omp => "npm install -g @oh-my-pi/pi-coding-agent",
                };
                status.unavailable_reason = Some(format!("{e}. Install with: {hint}"));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        match version_of(&bin, &["--version"]).await {
            Some(v) => {
                let min = Self::min_version(self.flavor);
                let ok = at_least(&v, min);
                status.available = ok;
                if !ok {
                    status.unavailable_reason =
                        Some(format!("{} {v} is older than the required {}.{}.{}", kind.display_name(), min.0, min.1, min.2));
                }
                status.version = Some(v);
                if ok {
                    status.models = match self.flavor {
                        Flavor::Pi => match models::discover(&bin, context).await {
                            Ok(discovery) => {
                                // Models that only this folder defines are missing from the list; say why.
                                status.unavailable_reason = discovery.skipped_project_resources.as_ref().map(|skipped| match skipped {
                                    models::Skipped::Dialog(dialog) => format!(
                                        "Models from this project were left out: Pi asked \"{dialog}\" while starting, and only a thread can answer. Start a thread to approve and use them."
                                    ),
                                    models::Skipped::Exited => {
                                        "Models from this project may be left out: Pi stopped while starting with them. Start a thread to see why.".into()
                                    }
                                });
                                discovery.models
                            }
                            Err(error) => {
                                // The executable still works: an interactive session can answer
                                // startup dialogs and use Pi's own configured model.
                                tracing::warn!(%error, "Pi model discovery failed");
                                status.unavailable_reason = Some(
                                    "Pi's models could not be listed. Start a thread to use its configured model, or refresh models."
                                        .into(),
                                );
                                Vec::new()
                            }
                        },
                        Flavor::Omp => {
                            let (models, reason) = omp_models_with_reason(omp_catalog(&bin, context).await);
                            status.unavailable_reason = reason;
                            models
                        }
                    };
                    for model in &status.models {
                        for effort in &model.efforts {
                            if !status.supported_efforts.contains(effort) {
                                status.supported_efforts.push(effort.clone());
                            }
                        }
                    }
                }
            }
            None => status.unavailable_reason = Some(format!("could not run `{} --version`", kind.default_binary())),
        }
        status
    }
}

async fn model_command_output(bin: &std::path::Path, args: &[&str], context: &ProbeContext) -> Option<Vec<u8>> {
    let mut command = crate::binary::command(bin).no_window();
    command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    if let Some(cwd) = &context.cwd {
        command.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut command, &context.env);
    match tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, crate::process_tree::output(&mut command)).await {
        Ok(Ok(output)) if output.status.success() => Some(output.stdout),
        _ => None,
    }
}

/// The catalog with a short reason when it is empty, so the picker can say why.
/// The provider stays available either way: a thread can use its configured model.
/// An empty list does not prove a sign-in problem, so the wording only asks to check.
fn omp_models_with_reason(catalog: Option<Vec<ProviderModel>>) -> (Vec<ProviderModel>, Option<String>) {
    match catalog {
        Some(models) if !models.is_empty() => (models, None),
        Some(models) => (
            models,
            Some(
                "Oh My Pi listed no models. Check you are signed in, then refresh models, or start a thread to use its configured model."
                    .into(),
            ),
        ),
        None => (
            Vec::new(),
            Some("Oh My Pi's models could not be listed. Start a thread to use its configured model, or refresh models.".into()),
        ),
    }
}

/// omp's chat models (`omp models ls --json`), or `None` when omp could not answer.
/// omp lists only the models it can run: those of providers it holds a login or
/// key for (any of them: Google Antigravity, ChatGPT, Claude, OpenRouter, …),
/// plus on-device models that need no sign-in.
pub(crate) async fn omp_catalog(bin: &std::path::Path, context: &ProbeContext) -> Option<Vec<ProviderModel>> {
    let output = model_command_output(bin, &["models", "ls", "--json"], context).await?;
    omp_models_from_json(&output)
}

/// Context windows omp reported, by selector. A later launch derives the
/// small-window keep-recent amount from them; a model this daemon has not
/// seen yet keeps omp's default until the next launch.
static OMP_KNOWN_WINDOWS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, u64>>> = std::sync::LazyLock::new(Default::default);

/// omp's default recent-history amount kept verbatim beside a summary
/// (`compaction.keepRecentTokens`).
const OMP_DEFAULT_KEEP_RECENT_TOKENS: u64 = 20_000;

/// The overlay values for an omp launch: Koko's fixed threshold when set,
/// plus a scaled keep-recent amount when the model's trigger line is at or
/// below the default keep amount. Without a threshold the trigger is the
/// window less omp's reserve (the larger of 16,384 and 15% of the window,
/// capped at half the window through a fixed threshold). `None` keep leaves omp's default, and an
/// explicit user keep-recent value is never scaled over.
fn omp_compaction_overlay(model: Option<&str>, threshold_tokens: Option<u64>, explicit_keep_recent: bool) -> (Option<u64>, Option<u64>) {
    let window = model.and_then(|model| OMP_KNOWN_WINDOWS.lock().ok()?.get(model).copied()).filter(|window| *window > 0);
    let Some(window) = window else { return (threshold_tokens, None) };
    let (threshold, trigger) = match threshold_tokens {
        Some(tokens) if tokens < window => (Some(tokens), tokens),
        _ => {
            // The reserve can eat most of a small window; cap it at half
            // the window (a fixed threshold at the other half) so the
            // trigger line leaves room to summarize against.
            let reserve = (window * 15 / 100).max(16_384);
            if reserve > window / 2 { (Some(window / 2), window / 2) } else { (threshold_tokens, window - reserve) }
        }
    };
    let keep = if explicit_keep_recent { None } else { crate::scaled_keep_recent(trigger, OMP_DEFAULT_KEEP_RECENT_TOKENS) };
    if let Some(keep) = keep {
        tracing::info!(model, window, trigger, keep, "small window: scaling omp keep-recent so compaction leaves output room");
    }
    // A capped-reserve threshold only exists to make the scaled keep usable;
    // without scaling (explicit user keep) leave omp's own trigger alone.
    if keep.is_none() && threshold != threshold_tokens {
        return (threshold_tokens, None);
    }
    (threshold, keep)
}

pub(crate) fn omp_models_from_json(output: &[u8]) -> Option<Vec<ProviderModel>> {
    let value = serde_json::from_slice::<Value>(output).ok()?;
    let items = value.get("models").and_then(Value::as_array)?;
    if let Ok(mut known) = OMP_KNOWN_WINDOWS.lock() {
        for item in items {
            if let (Some(id), Some(window)) = (
                item.get("selector").and_then(Value::as_str),
                item.get("contextWindow").and_then(Value::as_u64).filter(|window| *window > 0),
            ) {
                known.insert(id.to_string(), window);
            }
        }
    }
    let mut models: Vec<ProviderModel> = items
        .iter()
        .filter_map(|item| {
            let id = item.get("selector").and_then(Value::as_str)?.to_string();
            let provider = item.get("provider").and_then(Value::as_str).map(str::to_string);
            let display_name = item.get("name").and_then(Value::as_str).unwrap_or(&id).to_string();
            let efforts = item
                .get("thinking")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            Some(ProviderModel {
                is_default: id.ends_with("/default"),
                parameters: Vec::new(),
                variants: Vec::new(),
                image_input: crate::models::image_input_from(item),
                audio_input: crate::models::audio_input_from(item),
                id,
                display_name,
                resolved_id: None,
                description: None,
                provider,
                efforts,
                efforts_reported: item.get("thinking").and_then(Value::as_array).is_some(),
                default_effort: None,
            })
        })
        .collect();
    models.sort_by(|a, b| a.provider.cmp(&b.provider).then_with(|| a.display_name.cmp(&b.display_name)));
    Some(models)
}

/// Providers omp lists without any sign-in or key, and never picks as its default
/// model: Apple's on-device model (every recent Mac) and omp's bundled tiny models.
pub const OMP_ON_DEVICE_PROVIDERS: &[&str] = &["apple", "local"];

/// The providers in an omp catalog that the user set up (a login or a key), in catalog order.
pub fn omp_configured_providers(models: &[ProviderModel]) -> Vec<String> {
    let mut providers: Vec<String> = Vec::new();
    for provider in models.iter().filter_map(|model| model.provider.as_deref()) {
        if !OMP_ON_DEVICE_PROVIDERS.contains(&provider) && !providers.iter().any(|seen| seen == provider) {
            providers.push(provider.to_string());
        }
    }
    providers
}

#[async_trait]
impl AgentDriver for PiDriver {
    fn kind(&self) -> ProviderKind {
        Self::kind_of(self.flavor)
    }

    fn permission_mode_refusal(&self, mode: PermissionMode) -> Option<DriverError> {
        match self.flavor {
            Flavor::Pi => extension::mode_command(mode).err(),
            Flavor::Omp => approval_tier(mode).err(),
        }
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

    fn uses_session_picker_cache(&self) -> bool {
        true
    }

    async fn read_session(&self, context: &ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(self.kind(), context, id).await
    }

    async fn open_session_reader(&self, context: &ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(self.kind(), context).await
    }

    async fn one_shot_model(
        &self,
        cwd: &std::path::Path,
        prompt: &str,
        binary: Option<&PathBuf>,
        env: &std::collections::BTreeMap<String, String>,
        model: Option<&str>,
    ) -> Result<String> {
        let model = model.ok_or_else(|| DriverError::Unsupported("missing reply model".into()))?;
        let bin = resolve(self.kind(), binary)?;
        let mut cmd = crate::binary::command(&bin).no_window();
        koko_protocol::process::apply_spawn_env(&mut cmd, env);
        cmd.current_dir(cwd).args([
            "--print",
            "--no-session",
            "--no-tools",
            "--no-extensions",
            "--no-skills",
            "--no-context-files",
            "--model",
            model,
        ]);
        if self.flavor == Flavor::Omp {
            cmd.env("OMP_PROFILE", crate::omp_profile::resolve(env)?).args(["--no-rules", "--no-title", "--no-prewalk"]);
        }
        let output = crate::process_tree::output_with_input(&mut cmd, prompt.as_bytes()).await?;
        if !output.status.success() {
            return Err(DriverError::Protocol("Reply model unavailable".into()));
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        let kind = self.kind();
        if let Some(bridge) = config.native_tool_bridge.as_ref() {
            bridge.validate()?;
        }
        let app_tool_names = configured_app_tool_names(config.native_tool_bridge.as_ref());
        let bin = resolve(kind, config.binary.as_ref())?;
        if self.flavor == Flavor::Pi {
            let version = version_of(&bin, &["--version"])
                .await
                .ok_or_else(|| DriverError::Protocol("Could not read Pi's version. Verify the configured Pi executable.".into()))?;
            if !at_least(&version, Self::min_version(self.flavor)) {
                return Err(DriverError::VersionTooOld { found: version, required: "0.80.5".into() });
            }
        }
        if let Some(error) = self.permission_mode_refusal(config.permission_mode) {
            return Err(error);
        }
        let extension = match self.flavor {
            Flavor::Pi => Some(extension::StagedExtension::new(config.permission_mode)?),
            Flavor::Omp if config.native_tool_bridge.is_some() => Some(extension::StagedExtension::new(config.permission_mode)?),
            Flavor::Omp => None,
        };
        let mut cmd = crate::binary::command(&bin).no_window();
        cmd.current_dir(&config.cwd).args(["--mode", "rpc"]);
        let new_session_id = Uuid::new_v4().to_string();
        match self.flavor {
            Flavor::Pi => {
                match (&config.resume_session_id, config.fork) {
                    (Some(id), _) => {
                        // Rewind forks happen after spawn via the `fork {entryId}` command.
                        cmd.args(["--session", id]);
                    }
                    (None, _) => {
                        cmd.args(["--session-id", &new_session_id]);
                    }
                }
            }
            Flavor::Omp => {
                cmd.arg("--cwd").arg(&config.cwd);
                if let Some(id) = &config.resume_session_id {
                    cmd.args(["--resume", id]);
                }
                cmd.args(["--approval-mode", approval_tier(config.permission_mode)?]);
                // A lead keeps read-only built-ins; the private extension blocks every
                // other call, and the session does not start without it.
                if config
                    .native_tool_bridge
                    .as_ref()
                    .is_some_and(|bridge| bridge.restrictions.require_enforcement && !bridge.restrictions.allow_read_only_builtins)
                {
                    cmd.arg("--no-tools");
                }
            }
        }
        if let Some(model) = &config.model {
            cmd.args(["--model", model]);
        }
        if let Some(effort) = &config.effort {
            cmd.args(["--thinking", effort]);
        }
        koko_protocol::process::apply_spawn_env(&mut cmd, &config.env);
        if self.flavor == Flavor::Omp {
            let env = config.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect();
            cmd.env("OMP_PROFILE", crate::omp_profile::resolve(&env)?);
        }
        if let Some(extension) = &extension {
            extension.configure(&mut cmd, config.native_tool_bridge.as_ref());
        }
        // Only OMP takes a launch overlay (`--config`): its fixed token
        // trigger (`compaction.thresholdTokens`) and, on a small window, a
        // scaled `compaction.keepRecentTokens`. Pi exposes keep-recent only
        // in its settings files, which Koko never edits, so Pi keeps its own
        // value. An explicit user keep-recent in omp's config is respected.
        let compaction_overlay = match self.flavor {
            Flavor::Omp => {
                let explicit = extension::explicit_keep_recent(&config.cwd, &config.env);
                let (threshold, keep) = omp_compaction_overlay(config.model.as_deref(), config.compaction.auto_compact_tokens, explicit);
                match (threshold, keep) {
                    (None, None) => None,
                    _ => Some(extension::CompactionOverlay::new(threshold, keep)?),
                }
            }
            Flavor::Pi => None,
        };
        if let Some(overlay) = &compaction_overlay {
            overlay.configure(&mut cmd);
        }
        tracing::info!(bin = %bin.display(), cwd = %config.cwd.display(), flavor = ?self.flavor, "spawning pi-family agent");
        let child = Arc::new(NdjsonChild::spawn(cmd)?);

        let mut lifetime = crate::ndjson::SessionLifetime::new(child.clone());
        let (tx, rx) = mpsc::channel(1024);
        let (initialized_tx, initialized) = tokio::sync::watch::channel(None);
        let session = Arc::new(PiSession {
            flavor: self.flavor,
            child,
            events: tx,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(State::default()),
            ready: Mutex::new(None),
            initialized,
            command_gate: Mutex::new(()),
            extension,
            _compaction_overlay: compaction_overlay,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names,
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        });
        let (ready_tx, ready_rx) = oneshot::channel();
        *session.ready.lock().await = Some(ready_tx);
        let reader = session.clone();
        lifetime.track(tokio::spawn(async move { reader.read_loop().await }));

        let initializing = session.clone();
        lifetime.track(tokio::spawn(async move {
            let result = initializing.initialize(config, new_session_id, ready_rx).await;
            let failed = result.as_ref().err().map(ToString::to_string);
            let _ = initialized_tx.send(Some(result.map_err(|error| error.to_string())));
            if failed.is_some() {
                initializing.child.kill().await;
            }
        }));
        Ok(SpawnedSession { session: Box::new(Handle(session, lifetime)), events: rx })
    }
}

pub(crate) fn approval_tier(mode: PermissionMode) -> Result<&'static str> {
    match mode {
        PermissionMode::Supervised => Ok("always-ask"),
        PermissionMode::AcceptEdits => Ok("write"),
        PermissionMode::FullAccess => Ok("yolo"),
        PermissionMode::Auto => Err(DriverError::Unsupported(
            "Oh My Pi does not support Auto permissions; choose Supervised, Accept edits, or Full access".into(),
        )),
    }
}

/// Whether a prompt is held back for compaction. While it is, a steer is refused at once:
/// the orchestrator holds the turn lock Stop needs across `steer`, so a steer must never wait
/// for a prompt that is itself waiting. The gate is free during the wait, so other commands
/// (and Stop) go ahead and Pi decides.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
enum PromptHold {
    #[default]
    None,
    Waiting,
}

/// The hold, and the send that owns it: only that send may clear it.
#[derive(Clone, Copy, Default, Debug)]
struct HoldState {
    hold: PromptHold,
    owner: u64,
}

/// One send's claim on the hold. Setting or clearing the hold is synchronous, so a send that
/// ends or is dropped lets go at once, and never clears the hold of a send that came after it.
struct HoldGuard {
    session: Arc<PiSession>,
    owner: u64,
}

impl HoldGuard {
    fn set(&self, hold: PromptHold) {
        let owner = self.owner;
        self.session.prompt_hold.send_modify(|state| *state = HoldState { hold, owner });
    }

    fn release(&self) {
        let owner = self.owner;
        self.session.prompt_hold.send_if_modified(|state| {
            let mine = state.owner == owner && state.hold != PromptHold::None;
            if mine {
                state.hold = PromptHold::None;
            }
            mine
        });
    }
}

impl Drop for HoldGuard {
    fn drop(&mut self) {
        self.release();
    }
}

#[derive(Default)]
struct State {
    generation: u64,
    admission_revision: u64,
    activity_revision: u64,
    retrying: bool,
    compacting: bool,
    settling: bool,
    prompt_pending: bool,
    native_started: bool,
    native_command: Option<String>,
    compaction_noticed: bool,
    manual_compacting: bool,
    /// What each steer Pi queued during the running turn said, as the user sent it (Pi expands
    /// skills and templates in its own copy), oldest first.
    steered: Vec<SteerLog>,
    closed: bool,
    model: Value,
    default_effort: Option<String>,
    tool_previews: HashMap<String, String>,
    /// Commands of in-flight OMP bash calls. `tool_execution_end` omits
    /// `args`, so a backgrounded result would otherwise lose its title.
    bash_commands: HashMap<String, String>,
    /// OMP async bash calls that have not yet supplied a provider job id, keyed by
    /// runtime task id and tagged with the originating turn generation.
    unconfirmed_background_tasks: HashMap<String, u64>,
    /// Task ids that have emitted terminal evidence. Late provider acknowledgements
    /// must not reinsert them into the running-job maps.
    settled_background_tasks: HashSet<String>,
    /// OMP background job id -> runtime task id, for jobs not yet settled.
    background_jobs: HashMap<String, String>,
    context_window: Option<u64>,
    session_id: Option<String>,
    /// The newest user entry of the session as of the last turn boundary. The next
    /// turn's first user entry is the one after it, however many steers follow.
    /// `None` until the first successful read; `Some(None)` is a session without
    /// user entries.
    user_entry_baseline: Option<Option<String>>,
    /// Running usage last reported from a streaming update, so an unchanged one is not repeated.
    live_used_tokens: u64,
    /// Sequence number for synthetic assistant message ids.
    message_seq: u64,
    current_message: Option<String>,
    current_text: String,
    current_thinking: String,
    /// OMP streams many explicit content blocks in one native message.
    current_block: Option<usize>,
    block_content: HashMap<usize, (String, String)>,
    turn_usage: Usage,
    turn_cost: Option<f64>,
    turn_started: Option<std::time::Instant>,
    turn_error: Option<String>,
    aborted: bool,
    active: bool,
    /// Chunk reassembly for omp protocol v2.
    chunks: HashMap<String, (usize, Vec<Option<String>>)>,
}

struct PiSession {
    flavor: Flavor,
    child: Arc<NdjsonChild>,
    events: mpsc::Sender<DriverEvent>,
    pending: Mutex<HashMap<String, oneshot::Sender<std::result::Result<Value, String>>>>,
    /// UI request id -> registration, for approvals awaiting the user.
    pending_approvals: Mutex<HashMap<String, PendingApproval>>,
    state: Mutex<State>,
    ready: Mutex<Option<oneshot::Sender<()>>>,
    initialized: tokio::sync::watch::Receiver<Option<std::result::Result<(), String>>>,
    command_gate: Mutex<()>,
    extension: Option<extension::StagedExtension>,
    _compaction_overlay: Option<extension::CompactionOverlay>,
    pending_app_tools: Mutex<HashMap<String, u64>>,
    app_tool_names: HashSet<String>,
    /// Woken by every `compaction_end` (and by the process exiting) so a prompt held back
    /// during compaction can go out.
    compaction_ended: tokio::sync::Notify,
    /// A prompt is waiting for compaction to end; see [`PromptHold`].
    prompt_hold: tokio::sync::watch::Sender<HoldState>,
    /// Hands out the owner of each send's [`HoldGuard`].
    hold_owners: std::sync::atomic::AtomicU64,
}

#[derive(Clone)]
struct PendingApproval {
    kind: String,
    /// Distinguishes a reused native dialog id from an older timeout task.
    nonce: Uuid,
}

struct Handle(Arc<PiSession>, #[allow(dead_code)] crate::ndjson::SessionLifetime);

impl PiSession {
    async fn initialize(self: &Arc<Self>, config: SessionConfig, new_session_id: String, ready_rx: oneshot::Receiver<()>) -> Result<()> {
        let session = self;
        if session.flavor == Flavor::Omp {
            // Wait for `ready`, then negotiate chunked framing so big frames survive.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(30), ready_rx).await;
            let _ = session.call("negotiate_protocol", json!({ "protocolVersion": 2 })).await;
            // OMP keeps subagents on a dedicated observability channel. Progress
            // includes lifecycle, current tool, usage, and detached state without
            // leaking child prose into the parent transcript.
            if let Err(error) = session.call("set_subagent_subscription", json!({ "level": "progress" })).await {
                tracing::debug!(%error, "OMP subagent subscription unavailable");
            }
        }

        // Rewind: fork the persisted session at the first dropped user message.
        if config.fork
            && let Some(entry) = config.rewind.as_ref().and_then(|r| r.drop_from.turn_id.clone())
        {
            let cmd_name = match session.flavor {
                Flavor::Pi => "fork",
                Flavor::Omp => "branch",
            };
            // The turn may belong to a session the thread has left (an extension started a
            // new one): its entry is not in this one, and forking would fail or cut elsewhere.
            if let Some(entries) = session.user_entry_ids(std::time::Duration::from_secs(10)).await
                && !entries.contains(&entry)
            {
                return Err(DriverError::Other(anyhow::anyhow!(REWIND_ACROSS_SESSIONS)));
            }
            session.call(cmd_name, json!({ "entryId": entry })).await?;
        }

        let state = session.call("get_state", json!({})).await?;
        let session_id = state.get("sessionId").and_then(|s| s.as_str()).map(str::to_string).unwrap_or(new_session_id);
        let model = state.pointer("/model/id").and_then(|m| m.as_str()).map(|id| {
            let provider = state.pointer("/model/provider").and_then(|p| p.as_str()).unwrap_or("");
            if provider.is_empty() { id.to_string() } else { format!("{provider}/{id}") }
        });
        session.update_model_state(&state).await;
        session.state.lock().await.session_id = Some(session_id.clone());
        session.emit(DriverEvent::SessionBound { session_id, model }).await;
        // The first turn's start is the first user entry after the ones a resumed or forked session has.
        if let Some(entries) = session.user_entry_ids(std::time::Duration::from_secs(10)).await {
            session.state.lock().await.user_entry_baseline = Some(entries.last().cloned());
        }

        if let Some(extension) = &session.extension {
            if session.flavor == Flavor::Omp {
                extension.verify_omp_tools(&state, &session.app_tool_names)?;
            } else {
                let value = session.call("get_commands", json!({})).await?;
                extension.verify(&value)?;
                session.emit_commands(value).await;
            }
        } else if session.flavor == Flavor::Pi
            && let Ok(value) = session.call("get_commands", json!({})).await
        {
            session.emit_commands(value).await;
        }
        if session.flavor == Flavor::Omp {
            let value = session.call("get_available_commands", json!({})).await?;
            session.emit_commands(value).await;
        }
        Ok(())
    }

    async fn emit_commands(&self, mut value: Value) {
        if let Some(commands) = value.get_mut("commands").and_then(Value::as_array_mut) {
            commands.retain(|command| {
                !matches!(command.get("name").and_then(Value::as_str), Some(extension::COMMAND_SENTINEL | extension::MODE_COMMAND))
            });
        }
        self.emit(DriverEvent::CommandsUpdated(crate::provider_commands(&value["commands"]))).await;
    }

    async fn wait_initialized(&self) -> Result<()> {
        let mut initialized = self.initialized.clone();
        loop {
            if let Some(result) = initialized.borrow_and_update().clone() {
                return result.map_err(DriverError::Protocol);
            }
            initialized
                .changed()
                .await
                .map_err(|_| DriverError::ProcessExited("Pi initialization stopped; send again to resume".into()))?;
        }
    }

    async fn update_model_state(&self, state: &Value) {
        let mut st = self.state.lock().await;
        st.context_window = state.pointer("/model/contextWindow").and_then(Value::as_u64);
        st.model = state.get("model").cloned().unwrap_or(Value::Null);
        if st.default_effort.is_none() {
            st.default_effort = state.get("thinkingLevel").and_then(Value::as_str).map(str::to_string);
        }
    }

    async fn emit(&self, ev: DriverEvent) {
        let _ = self.events.send(ev).await;
    }

    async fn call(&self, ty: &str, mut params: Value) -> Result<Value> {
        let timeout = std::time::Duration::from_secs(if matches!(ty, "compact" | "prompt" | "handoff") { 600 } else { 60 });
        self.call_with_timeout(ty, &mut params, timeout).await
    }

    async fn call_with_timeout(&self, ty: &str, params: &mut Value, timeout: std::time::Duration) -> Result<Value> {
        let id = Uuid::new_v4().simple().to_string();
        let (tx, mut rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);
        params["id"] = Value::String(id.clone());
        params["type"] = Value::String(ty.into());
        // A prompt or handoff that was written but never acknowledged may
        // already have run: outcome unknown, never a plain retryable failure.
        // A definite rejection the agent answers with stays a protocol error.
        let dispatch = matches!(ty, "prompt" | "handoff");
        if let Err(error) = self.child.write(params).await {
            self.pending.lock().await.remove(&id);
            return Err(if dispatch {
                DriverError::OutcomeUnknown(format!("{ty} may have been sent before the write failed: {error}"))
            } else {
                error
            });
        }
        loop {
            match tokio::time::timeout(timeout, &mut rx).await {
                Ok(Ok(Ok(v))) => return Ok(v),
                Ok(Ok(Err(e))) if dispatch && e == "process exited" => {
                    return Err(DriverError::OutcomeUnknown(format!("{ty} was sent but the agent exited before answering")));
                }
                Ok(Ok(Err(e))) => return Err(DriverError::Protocol(format!("{ty}: {e}"))),
                Ok(Err(_)) if dispatch => {
                    return Err(DriverError::OutcomeUnknown(format!("{ty} was sent but the agent exited before answering")));
                }
                Ok(Err(_)) => return Err(DriverError::ProcessExited("agent exited while waiting for a response".into())),
                Err(_) if !self.pending_approvals.lock().await.is_empty() && !self.state.lock().await.closed => {
                    // User input is not a hung provider. Keep the native request alive
                    // until answered, withdrawn, or interrupted.
                }
                Err(_) => {
                    self.pending.lock().await.remove(&id);
                    if matches!(ty, "compact" | "prompt" | "handoff") {
                        self.child.kill().await;
                    }
                    return Err(if dispatch {
                        DriverError::OutcomeUnknown(format!("{ty} was sent but the agent did not answer in time"))
                    } else {
                        DriverError::Protocol(format!("{ty}: timed out; send again to resume the saved conversation"))
                    });
                }
            }
        }
    }

    async fn read_loop(self: Arc<Self>) {
        loop {
            let line = {
                let mut rx = self.child.lines.lock().await;
                rx.recv().await
            };
            let Some(v) = line else { break };
            if let Some(v) = self.reassemble(v).await {
                self.handle_frame(v).await;
            }
        }
        let code = self.child.wait().await;
        self.state.lock().await.closed = true;
        self.compaction_ended.notify_waiters();
        self.withdraw_requests().await;
        for (_, tx) in self.pending.lock().await.drain() {
            let _ = tx.send(Err("process exited".into()));
        }
        let error = match code {
            Some(0) | None => None,
            Some(c) => Some(format!("exit code {c}")),
        };
        self.emit(DriverEvent::Exited { code, error }).await;
    }

    /// omp v2 splits frames over 1 MiB into `rpc_chunk` parts.
    async fn reassemble(&self, v: Value) -> Option<Value> {
        if v.get("type").and_then(|t| t.as_str()) != Some("rpc_chunk") {
            return Some(v);
        }
        let chunk_id = v.get("chunkId").and_then(|c| c.as_str())?.to_string();
        let index = v.get("index").and_then(|i| i.as_u64())? as usize;
        let count = v.get("count").and_then(|c| c.as_u64())? as usize;
        let data = v.get("data").and_then(|d| d.as_str())?;
        let decoded = base64::engine::general_purpose::STANDARD.decode(data).ok()?;
        let piece = String::from_utf8(decoded).ok()?;
        let mut st = self.state.lock().await;
        let entry = st.chunks.entry(chunk_id.clone()).or_insert_with(|| (count, vec![None; count]));
        if index < entry.1.len() {
            entry.1[index] = Some(piece);
        }
        if entry.1.iter().all(Option::is_some) {
            let joined: String = entry.1.iter().flatten().cloned().collect();
            st.chunks.remove(&chunk_id);
            return serde_json::from_str(&joined).ok();
        }
        None
    }

    async fn complete_omp_block(&self) {
        let completion = {
            let mut st = self.state.lock().await;
            st.current_block.take().and_then(|index| {
                let id = st.current_message.as_ref()?.clone();
                let (text, thinking) = st.block_content.get(&index)?.clone();
                if text.is_empty() && thinking.is_empty() {
                    return None;
                }
                Some(DriverEvent::MessageCompleted {
                    message_id: format!("{id}:b{index}"),
                    origin: EventOrigin::Root,
                    text,
                    thinking: if thinking.is_empty() { None } else { Some(thinking) },
                })
            })
        };
        if let Some(completion) = completion {
            self.emit(completion).await;
        }
    }

    async fn handle_frame(self: &Arc<Self>, v: Value) {
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match ty {
            "ready" => {
                if let Some(tx) = self.ready.lock().await.take() {
                    let _ = tx.send(());
                }
            }
            "response" => {
                let Some(id) = v.get("id").and_then(|i| i.as_str()) else { return };
                if let Some(tx) = self.pending.lock().await.remove(id) {
                    let out = if v.get("success").and_then(|s| s.as_bool()).unwrap_or(false) {
                        Ok(v.get("data").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(v.get("error").and_then(|e| e.as_str()).unwrap_or("error").to_string())
                    };
                    let _ = tx.send(out);
                }
            }
            "available_commands_update" => self.emit_commands(v).await,
            "session_info_update" => {
                self.emit(DriverEvent::SessionMetadata { title: v.get("title").and_then(Value::as_str).map(str::to_owned), effort: None })
                    .await;
                if let Some(id) = v.get("sessionId").and_then(Value::as_str) {
                    self.state.lock().await.session_id = Some(id.to_owned());
                    self.emit(DriverEvent::SessionBound { session_id: id.to_owned(), model: None }).await;
                }
            }
            "config_update" => {
                if v.get("model").is_some() {
                    self.update_model_state(&v).await;
                }
                if let Some(effort) = v.get("thinkingLevel").and_then(Value::as_str) {
                    self.state.lock().await.default_effort = Some(effort.into());
                }
                let session_id = self.state.lock().await.session_id.clone();
                if let Some(session_id) = session_id {
                    let model = v.pointer("/model/id").and_then(Value::as_str).map(|id| {
                        let provider = v.pointer("/model/provider").and_then(Value::as_str).unwrap_or("");
                        if provider.is_empty() { id.to_owned() } else { format!("{provider}/{id}") }
                    });
                    self.emit(DriverEvent::SessionBound { session_id, model }).await;
                }
                self.emit(DriverEvent::SessionMetadata {
                    title: None,
                    effort: v.get("thinkingLevel").and_then(Value::as_str).map(str::to_owned),
                })
                .await;
            }
            "command_output" => {
                if let Some(text) = v.get("text").and_then(Value::as_str) {
                    let mut st = self.state.lock().await;
                    st.message_seq += 1;
                    let id = format!("command-{}", st.message_seq);
                    let command = st.native_command.as_deref().unwrap_or("command");
                    let text = format!("### omp · /{command}\n\n{}", crate::account_auth::strip_ansi(text));
                    drop(st);
                    self.emit(DriverEvent::MessageCompleted { message_id: id, origin: EventOrigin::Root, text, thinking: None }).await;
                }
            }
            "agent_start" => {
                let mut st = self.state.lock().await;
                st.native_started = true;
                st.activity_revision += 1;
                if !st.active {
                    st.active = true;
                    st.turn_started = Some(std::time::Instant::now());
                    st.turn_usage = Usage::default();
                    st.turn_cost = None;
                    st.turn_error = None;
                    st.aborted = false;
                }
                let aborted = st.aborted;
                drop(st);
                if aborted {
                    // Stop may arrive during prompt preflight before Pi has a run
                    // to abort. Cancel again as soon as the run is committed.
                    let session = self.clone();
                    tokio::spawn(async move {
                        let _ = session.cancel_native_work().await;
                    });
                }
            }
            "message_start" => {
                let msg = &v["message"];
                if msg.get("role").and_then(|r| r.as_str()) == Some("assistant") {
                    let mut st = self.state.lock().await;
                    st.live_used_tokens = 0;
                    st.message_seq += 1;
                    st.current_message = Some(format!("m{}", st.message_seq));
                    st.current_text.clear();
                    st.current_thinking.clear();
                    st.current_block = None;
                    st.block_content.clear();
                }
            }
            "message_update" => {
                if self.flavor == Flavor::Pi {
                    self.report_live_usage(&v["usage"]).await;
                }
                let ev = &v["assistantMessageEvent"];
                let message_id = match self.state.lock().await.current_message.clone() {
                    Some(m) => m,
                    None => return,
                };
                if self.flavor == Flavor::Omp {
                    let index = ev.get("contentIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let previous = self.state.lock().await.current_block;
                    if previous.is_some_and(|previous| previous != index) {
                        self.complete_omp_block().await;
                    }
                    let block_id = format!("{message_id}:b{index}");
                    let mut st = self.state.lock().await;
                    st.current_block = Some(index);
                    let content = st.block_content.entry(index).or_default();
                    let event = ev.get("type").and_then(Value::as_str);
                    let delta = ev.get("delta").and_then(Value::as_str).unwrap_or("");
                    match event {
                        Some("text_delta") | Some("refusal_delta") => content.0.push_str(delta),
                        Some("thinking_delta") => content.1.push_str(delta),
                        Some("text_end") | Some("refusal_end") => {
                            if let Some(text) = ev.get("content").and_then(Value::as_str) {
                                content.0 = text.into();
                            }
                        }
                        Some("thinking_end") => {
                            if let Some(text) = ev.get("content").and_then(Value::as_str) {
                                content.1 = text.into();
                            }
                        }
                        _ => {}
                    }
                    drop(st);
                    match event {
                        Some("text_delta") | Some("refusal_delta") => {
                            self.emit(DriverEvent::TextDelta { message_id: block_id, origin: EventOrigin::Root, delta: delta.into() }).await
                        }
                        Some("thinking_delta") => {
                            self.emit(DriverEvent::ThinkingDelta { message_id: block_id, origin: EventOrigin::Root, delta: delta.into() })
                                .await
                        }
                        Some("thinking_end") => {
                            self.emit(DriverEvent::ThinkingCompleted { message_id: block_id, origin: EventOrigin::Root }).await;
                            self.complete_omp_block().await;
                        }
                        Some("text_end") | Some("refusal_end") => self.complete_omp_block().await,
                        _ => {}
                    }
                    return;
                }
                match ev.get("type").and_then(|t| t.as_str()) {
                    Some("text_delta") | Some("refusal_delta") => {
                        if let Some(d) = ev.get("delta").and_then(|d| d.as_str()) {
                            self.state.lock().await.current_text.push_str(d);
                            self.emit(DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta: d.to_string() }).await;
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(d) = ev.get("delta").and_then(|d| d.as_str()) {
                            self.state.lock().await.current_thinking.push_str(d);
                            self.emit(DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta: d.to_string() }).await;
                        }
                    }
                    Some("thinking_end") => self.emit(DriverEvent::ThinkingCompleted { message_id, origin: EventOrigin::Root }).await,
                    _ => {}
                }
            }
            "message_end" => {
                let message = &v["message"];
                if message["role"].as_str() == Some("assistant") {
                    let window = self.state.lock().await.context_window;
                    if let (Some(window_tokens), Some(usage)) = (window, message.get("usage")) {
                        let used_tokens = ["input", "output", "cacheRead", "cacheWrite"]
                            .iter()
                            .filter_map(|key| usage.get(key).and_then(Value::as_u64))
                            .sum();
                        self.emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                            context: Some(koko_protocol::ContextUsage { used_tokens, window_tokens }),
                            limits: None,
                            prompt_cache: None,
                        }))
                        .await;
                    }
                }
                let msg = &v["message"];
                if self.flavor == Flavor::Omp && is_omp_async_result(msg) {
                    self.settle_omp_jobs(std::slice::from_ref(msg)).await;
                }
                if msg.get("role").and_then(|r| r.as_str()) != Some("assistant") {
                    return;
                }
                if self.flavor == Flavor::Omp {
                    // Close the streamed block before authoritative reconciliation so
                    // an earlier block cannot capture the final block's logical id.
                    self.complete_omp_block().await;
                }
                let (message_id, text, thinking) = {
                    let mut st = self.state.lock().await;
                    let id = st.current_message.take().unwrap_or_else(|| "m0".into());
                    let mut text = String::new();
                    let mut thinking = String::new();
                    for block in msg.get("content").and_then(|c| c.as_array()).into_iter().flatten().filter(|_| self.flavor == Flavor::Pi) {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("text") | Some("refusal") => text.push_str(crate::assistant_block_text(block).unwrap_or("")),
                            Some("thinking") => thinking.push_str(block.get("thinking").and_then(|t| t.as_str()).unwrap_or("")),
                            _ => {}
                        }
                    }
                    if let Some(u) = msg.get("usage") {
                        // Basis: `input` is fresh input; cache reads and writes are apart.
                        st.turn_usage.input_tokens += u.get("input").and_then(|x| x.as_u64()).unwrap_or(0);
                        st.turn_usage.output_tokens += u.get("output").and_then(|x| x.as_u64()).unwrap_or(0);
                        st.turn_usage.cache_read_tokens += u.get("cacheRead").and_then(|x| x.as_u64()).unwrap_or(0);
                        let cache_write = u.get("cacheWrite").and_then(|x| x.as_u64()).unwrap_or(0);
                        st.turn_usage.cache_write_tokens += cache_write;
                        // `cacheWrite1h` is the one-hour part of `cacheWrite`,
                        // kept apart because it prices higher. Capped so the
                        // subset can never outgrow its total.
                        st.turn_usage.cache_write_1h_tokens += u.get("cacheWrite1h").and_then(|x| x.as_u64()).unwrap_or(0).min(cache_write);
                        // No cost total is no reported cost, not a reported zero.
                        if let Some(cost) = u.pointer("/cost/total").and_then(|x| x.as_f64()) {
                            *st.turn_cost.get_or_insert(0.0) += cost;
                        }
                    }
                    match msg.get("stopReason").and_then(|s| s.as_str()) {
                        Some("error") => {
                            st.turn_error = Some(msg.get("errorMessage").and_then(|e| e.as_str()).unwrap_or("model error").to_string())
                        }
                        Some("aborted") => st.aborted = true,
                        _ => {}
                    }
                    (id, text, thinking)
                };
                if self.flavor == Flavor::Omp {
                    // Preserve native boundaries and exact text. Progress before tool
                    // calls belongs to the work log, not to the terminal answer.
                    for (index, block) in msg.get("content").and_then(Value::as_array).into_iter().flatten().enumerate() {
                        let (text, thinking) = match block.get("type").and_then(Value::as_str) {
                            Some("text") | Some("refusal") => (crate::assistant_block_text(block).unwrap_or("").to_string(), None),
                            Some("thinking") => (String::new(), block.get("thinking").and_then(Value::as_str).map(str::to_string)),
                            _ => continue,
                        };
                        self.emit(DriverEvent::MessageCompleted {
                            message_id: format!("{message_id}:b{index}"),
                            origin: EventOrigin::Root,
                            text,
                            thinking,
                        })
                        .await;
                    }
                    return;
                }
                if !text.is_empty() || !thinking.is_empty() {
                    self.emit(DriverEvent::MessageCompleted {
                        message_id,
                        origin: EventOrigin::Root,
                        text,
                        thinking: if thinking.is_empty() { None } else { Some(thinking) },
                    })
                    .await;
                }
            }
            "tool_execution_start" => {
                if let Some(id) = v.get("toolCallId").and_then(Value::as_str) {
                    let mut st = self.state.lock().await;
                    if st.tool_previews.len() < MAX_ACTIVE_TOOLS {
                        st.tool_previews.insert(id.to_string(), String::new());
                    }
                }
                if self.flavor == Flavor::Omp {
                    self.emit_omp_background_process(&v).await;
                }
                self.emit(DriverEvent::ToolStarted(ToolCall {
                    id: v.get("toolCallId").and_then(|i| i.as_str()).unwrap_or("").to_string(),
                    name: v.get("toolName").and_then(|n| n.as_str()).unwrap_or("tool").to_string(),
                    input: v.get("args").cloned().unwrap_or(Value::Null),
                    // Pi tags a call that another tool made (a script calling `ctx.executeTool`).
                    parent_id: v.get("parentToolCallId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_string),
                }))
                .await;
            }
            "tool_execution_update" => {
                if let Some(id) = v.get("toolCallId").and_then(Value::as_str) {
                    let snapshot = tool_preview(&v["partialResult"]);
                    let delta = {
                        let mut st = self.state.lock().await;
                        st.tool_previews.get_mut(id).and_then(|previous| {
                            // Pi sends cumulative snapshots. An append-only transcript
                            // can safely stream only an extending prefix; final output
                            // remains authoritative when a tool rewrites its snapshot.
                            let delta = snapshot.strip_prefix(previous.as_str()).filter(|s| !s.is_empty()).map(str::to_string);
                            if delta.is_some() {
                                *previous = snapshot;
                            }
                            delta
                        })
                    };
                    if let Some(delta) = delta {
                        self.emit(DriverEvent::ToolOutputDelta { tool_call_id: id.to_string(), delta }).await;
                    }
                }
                if self.flavor == Flavor::Omp {
                    self.emit_omp_background_process(&v).await;
                }
            }
            "tool_execution_end" => {
                if self.flavor == Flavor::Omp {
                    self.emit_omp_background_process(&v).await;
                }
                if let Some(id) = v.get("toolCallId").and_then(Value::as_str) {
                    let mut st = self.state.lock().await;
                    st.tool_previews.remove(id);
                    st.bash_commands.remove(id);
                }
                let content = v.pointer("/result/content").cloned().unwrap_or(Value::Null);
                self.emit(DriverEvent::ToolCompleted {
                    tool_call_id: v.get("toolCallId").and_then(|i| i.as_str()).unwrap_or("").to_string(),
                    output: json!({ "content": content, "details": v.pointer("/result/details") }),
                    is_error: v.get("isError").and_then(|e| e.as_bool()).unwrap_or(false),
                })
                .await;
            }
            "subagent_lifecycle" | "subagent_progress" if self.flavor == Flavor::Omp => {
                if let Some(task) = omp_subagent_task(&v) {
                    self.emit(DriverEvent::RuntimeTaskStarted(task)).await;
                }
            }
            "agent_end" => {
                // pi finishes with `agent_settled`; omp has no such frame and marks the last `agent_end`.
                let terminal = match self.flavor {
                    Flavor::Pi => false,
                    Flavor::Omp => v.get("isTerminal").and_then(|t| t.as_bool()) != Some(false),
                };
                if terminal {
                    self.schedule_finish().await;
                }
            }
            "agent_settled" => {
                self.schedule_finish().await;
            }
            "extension_ui_request" => self.handle_ui_request(&v).await,
            "auto_retry_start" => {
                {
                    let mut st = self.state.lock().await;
                    st.retrying = true;
                    st.activity_revision += 1;
                }
                let reason = v.get("errorMessage").and_then(|e| e.as_str()).unwrap_or("provider error");
                let (text, data) = retry_notice(&v, reason);
                self.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: Some(data) }).await;
            }
            "auto_retry_end" => {
                let mut st = self.state.lock().await;
                st.retrying = false;
                st.activity_revision += 1;
                if v.get("success").and_then(Value::as_bool) == Some(true) {
                    st.turn_error = None;
                } else if !st.aborted {
                    st.turn_error = Some(v.get("finalError").and_then(Value::as_str).unwrap_or("Pi exhausted its retries").to_string());
                }
            }
            "compaction_start" | "auto_compaction_start" => {
                let manual = {
                    let mut st = self.state.lock().await;
                    st.activity_revision += 1;
                    st.compacting = true;
                    st.manual_compacting
                };
                // Automatic compaction says so; a manual one keeps its words.
                // Pi names the trigger in `reason` (`threshold` for its own),
                // and the auto frame needs no reason at all.
                let automatic = !manual
                    && (v.get("type").and_then(Value::as_str) == Some("auto_compaction_start")
                        || matches!(v.get("reason").and_then(Value::as_str), Some("threshold" | "overflow" | "auto" | "automatic")));
                let text = if automatic { "Automatically compacting context" } else { "compacting context" };
                self.emit(DriverEvent::Notice { level: NoticeLevel::Info, text: text.into(), data: None }).await
            }
            "compaction_end" | "auto_compaction_end" => {
                {
                    let mut st = self.state.lock().await;
                    st.activity_revision += 1;
                    st.compacting = false;
                    st.compaction_noticed = true;
                }
                self.compaction_ended.notify_waiters();
                let error = v.get("errorMessage").and_then(Value::as_str);
                if v.get("willRetry").and_then(Value::as_bool) == Some(true) && error.is_none() {
                    self.state.lock().await.turn_error = None;
                }
                self.emit(DriverEvent::Notice {
                    level: if error.is_some() { NoticeLevel::Warning } else { NoticeLevel::Info },
                    text: error.map(|error| format!("Context compaction failed: {error}")).unwrap_or_else(|| {
                        if v.get("aborted").and_then(Value::as_bool) == Some(true) {
                            "Compaction interrupted".into()
                        } else {
                            "Context compacted".into()
                        }
                    }),
                    data: None,
                })
                .await;
            }
            "extension_error" => {
                if let Some(extension) = &self.extension
                    && v.get("extensionPath").and_then(Value::as_str).is_some_and(|path| std::path::Path::new(path) == extension.path())
                {
                    // A broken approval hook must never leave a live unrestricted
                    // Pi process behind. Other user extensions keep their notices.
                    self.state.lock().await.turn_error =
                        Some("Koko's Pi permission extension failed. Fix the extension error and reconnect.".into());
                    self.child.kill().await;
                }
                self.emit(DriverEvent::Notice {
                    level: NoticeLevel::Warning,
                    text: format!("extension error: {}", v.get("error").and_then(|e| e.as_str()).unwrap_or("")),
                    data: None,
                })
                .await;
            }
            "model_changed" => {
                let session = self.clone();
                tokio::spawn(async move {
                    if let Ok(state) = session.call("get_state", json!({})).await {
                        session.update_model_state(&state).await;
                        let model = state.pointer("/model/id").and_then(Value::as_str).map(|id| {
                            let provider = state.pointer("/model/provider").and_then(Value::as_str).unwrap_or("");
                            if provider.is_empty() { id.to_string() } else { format!("{provider}/{id}") }
                        });
                        let sid = session.state.lock().await.session_id.clone().unwrap_or_default();
                        session.emit(DriverEvent::SessionBound { session_id: sid, model }).await;
                    }
                });
            }
            _ => crate::diagnostics::record_unrecognized(PiDriver::kind_of(self.flavor).as_str(), ty, &v),
        }
    }

    async fn admission_revision(&self) -> u64 {
        self.state.lock().await.admission_revision
    }

    /// Pi rejects every prompt while it compacts, including compaction an extension
    /// started after the previous turn settled. Hold a prompt back until it ends.
    /// Returns when compaction ended, the session closed or was stopped, or at
    /// `deadline` (one for the whole send, so a second wait never starts a fresh
    /// [`COMPACTION_WAIT`]). At the deadline the lost `compaction_end` is given up on:
    /// the session stops counting itself as compacting and the prompt goes out.
    async fn wait_for_compaction_end(&self, admitted_at: u64, deadline: tokio::time::Instant) {
        loop {
            // Register before reading the state so an end signalled in between is not missed.
            let ended = self.compaction_ended.notified();
            tokio::pin!(ended);
            ended.as_mut().enable();
            {
                let mut st = self.state.lock().await;
                if !st.compacting || st.closed || st.admission_revision != admitted_at {
                    return;
                }
                if tokio::time::Instant::now() >= deadline {
                    st.compacting = false;
                    return;
                }
            }
            let _ = tokio::time::timeout_at(deadline, ended).await;
        }
    }

    /// Whether a prompt admitted at `admitted_at` still has to wait for compaction.
    async fn compaction_blocks(&self, admitted_at: u64, deadline: tokio::time::Instant) -> bool {
        let st = self.state.lock().await;
        st.compacting && !st.closed && st.admission_revision == admitted_at && tokio::time::Instant::now() < deadline
    }

    /// A claim on the hold for one send.
    fn claim_hold(self: &Arc<Self>) -> HoldGuard {
        let owner = self.hold_owners.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        HoldGuard { session: self.clone(), owner }
    }

    fn prompt_held(&self) -> bool {
        self.prompt_hold.borrow().hold != PromptHold::None
    }

    /// Refuse steers while a prompt admitted at `admitted_at` has to wait for compaction, and
    /// say whether it does. With nothing compacting there is nothing to wait for and no hold.
    async fn hold_for_compaction(&self, hold: &HoldGuard, admitted_at: u64) -> bool {
        let st = self.state.lock().await;
        let waits = st.compacting && !st.closed && st.admission_revision == admitted_at;
        if waits {
            hold.set(PromptHold::Waiting);
        } else {
            hold.release();
        }
        waits
    }

    async fn begin_turn(&self, manual_compacting: bool, admitted_at: u64) -> Result<Option<u64>> {
        let mut st = self.state.lock().await;
        if st.admission_revision != admitted_at {
            drop(st);
            self.emit(DriverEvent::TurnCompleted {
                stop_reason: StopReason::Interrupted,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 0,
                anchors: crate::TurnAnchors::default(),
                partial: false,
            })
            .await;
            return Ok(None);
        }
        if st.active || st.closed {
            return Err(DriverError::Protocol("Pi is busy or closed. Queue the message or reconnect the session.".into()));
        }
        st.generation += 1;
        st.active = true;
        st.settling = false;
        st.prompt_pending = true;
        st.native_started = false;
        st.retrying = false;
        // `compacting` is kept: a compaction that began since the wait is real, and Pi's
        // rejection of the prompt sends it back to waiting. A lost end is dropped at the
        // wait's deadline.
        st.manual_compacting = manual_compacting;
        st.compaction_noticed = false;
        st.steered.clear();
        st.native_command = None;
        st.turn_started = Some(std::time::Instant::now());
        st.turn_usage = Usage::default();
        st.turn_cost = None;
        st.turn_error = None;
        st.aborted = false;
        st.tool_previews.clear();
        st.bash_commands.clear();
        Ok(Some(st.generation))
    }

    async fn schedule_finish(self: &Arc<Self>) {
        let generation = {
            let mut st = self.state.lock().await;
            if !st.active || st.settling || st.closed || st.manual_compacting {
                return;
            }
            st.settling = true;
            st.generation
        };
        let session = self.clone();
        tokio::spawn(async move {
            session.finish_turn(generation).await;
        });
    }

    async fn finish_turn(&self, generation: u64) {
        // An admitted steer can still be in prompt preflight when the previous
        // native run settles. Wait for its acknowledgement before testing idle.
        let _gate = self.command_gate.lock().await;
        // A settled callback may start extension compaction or retries. Verify
        // the entire idle/anchor boundary, including events received while the
        // anchor request was pending, before publishing terminal state.
        let (anchor, usage, cost, duration_ms, error, aborted, handoff_notice) = loop {
            let revision = {
                let st = self.state.lock().await;
                if !st.active || st.closed || st.generation != generation {
                    return;
                }
                st.activity_revision
            };
            if self.flavor == Flavor::Pi {
                let idle = self.call_with_timeout("get_state", &mut json!({}), std::time::Duration::from_secs(2)).await;
                if let Ok(state) = &idle {
                    self.adopt_live_session(state, generation).await;
                }
                let mut st = self.state.lock().await;
                if !st.active || st.closed || st.generation != generation {
                    return;
                }
                match idle {
                    Ok(state)
                        if state["isStreaming"] == false
                            && state["isCompacting"] == false
                            && state.get("pendingMessageCount").and_then(Value::as_u64).unwrap_or(0) == 0
                            && revision == st.activity_revision
                            && !st.prompt_pending
                            && !st.retrying
                            && !st.compacting => {}
                    Ok(_) => {
                        drop(st);
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                    Err(error) => {
                        st.turn_error =
                            Some(format!("Could not verify Pi finished: {error}. Send again to resume the saved conversation."));
                        drop(st);
                        self.child.kill().await;
                        return;
                    }
                }
            }
            let entries = self.user_entry_ids(std::time::Duration::from_secs(2)).await;
            let mut st = self.state.lock().await;
            if !st.active || st.closed || st.generation != generation {
                return;
            }
            if self.flavor == Flavor::Pi && (st.activity_revision != revision || st.retrying || st.compacting || st.prompt_pending) {
                continue;
            }
            // The turn started at its first user entry, however many steers came after it.
            let anchor = entries.as_deref().and_then(|entries| turn_anchor(entries, st.user_entry_baseline.as_ref()));
            if let Some(entries) = &entries {
                st.user_entry_baseline = Some(entries.last().cloned());
            }
            st.active = false;
            st.settling = false;
            st.tool_previews.clear();
            st.bash_commands.clear();
            let duration = st.turn_started.take().map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
            let handoff_notice = self.flavor == Flavor::Omp && st.native_command.as_deref() == Some("handoff") && !st.compaction_noticed;
            break (
                anchor,
                std::mem::take(&mut st.turn_usage),
                st.turn_cost.take(),
                duration,
                st.turn_error.take(),
                st.aborted,
                handoff_notice,
            );
        };
        self.withdraw_requests().await;
        // OMP handoff can compact without emitting the compaction lifecycle frames.
        if handoff_notice && !aborted && error.is_none() {
            self.emit(DriverEvent::Notice { level: NoticeLevel::Info, text: "Context compacted".into(), data: None }).await;
        }
        let anchors = crate::TurnAnchors { turn_id: anchor, previous_end: None };
        let ev = if aborted {
            DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, usage, cost_usd: cost, duration_ms, anchors, partial: true }
        } else if let Some(error) = error {
            DriverEvent::turn_failed(PiDriver::kind_of(self.flavor), error)
        } else {
            DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, usage, cost_usd: cost, duration_ms, anchors, partial: false }
        };
        self.emit(ev).await;
        drop(_gate);
        if self.flavor == Flavor::Omp {
            self.reconcile_omp_jobs(generation).await;
        }
        // Stats cannot delay completion or overwrite the next turn's context.
        if let Ok(stats) = self.call_with_timeout("get_session_stats", &mut json!({}), std::time::Duration::from_secs(2)).await
            && let (Some(used_tokens), Some(window_tokens)) = (
                stats.pointer("/contextUsage/tokens").and_then(Value::as_u64),
                stats.pointer("/contextUsage/contextWindow").and_then(Value::as_u64),
            )
        {
            let event = DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                context: Some(koko_protocol::ContextUsage { used_tokens, window_tokens }),
                limits: None,
                prompt_cache: None,
            });
            let Ok(permit) = self.events.reserve().await else { return };
            let st = self.state.lock().await;
            if st.generation != generation || st.active || st.closed {
                return;
            }
            permit.send(event);
        }
    }

    /// Pi 0.84.2 and newer attach the message's running usage to every streaming update,
    /// so the context meter moves while the answer is written, not only when it ends.
    async fn report_live_usage(&self, usage: &Value) {
        let Some(used_tokens) = usage.get("totalTokens").and_then(Value::as_u64).filter(|tokens| *tokens > 0) else { return };
        let window_tokens = {
            let mut st = self.state.lock().await;
            let Some(window) = st.context_window.filter(|window| *window > 0) else { return };
            if st.live_used_tokens == used_tokens {
                return;
            }
            st.live_used_tokens = used_tokens;
            window
        };
        self.emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
            context: Some(koko_protocol::ContextUsage { used_tokens, window_tokens }),
            limits: None,
            prompt_cache: None,
        }))
        .await;
    }

    /// Entry ids of the session's user messages, oldest first. `None` when Pi did not answer.
    async fn user_entry_ids(&self, timeout: std::time::Duration) -> Option<Vec<String>> {
        let command = if self.flavor == Flavor::Pi { "get_fork_messages" } else { "get_branch_messages" };
        let data = self.call_with_timeout(command, &mut json!({}), timeout).await.ok()?;
        let messages = data.get("messages").and_then(Value::as_array)?;
        Some(messages.iter().filter_map(|message| message.get("entryId").and_then(Value::as_str)).map(str::to_string).collect())
    }

    /// Follow a session switch an extension made (`ctx.newSession()`, `switchSession`):
    /// Pi keeps running, but the thread now lives in another session, and a later
    /// resume must open that one. `state` is an answer to `get_state`.
    async fn adopt_live_session(&self, state: &Value, generation: u64) {
        let Some(session_id) = state.get("sessionId").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return };
        let previous = {
            let mut st = self.state.lock().await;
            if st.closed || st.generation != generation || st.session_id.as_deref().is_none_or(|current| current == session_id) {
                return;
            }
            let previous = st.session_id.replace(session_id.to_string());
            // The old session's user entries say nothing about the new one.
            st.user_entry_baseline = None;
            previous
        };
        // The daemon keeps the old session out of "Import all" and refuses to rewind into it:
        // the earlier turns' rewind points are entries of that session, not of this one.
        self.emit(DriverEvent::Notice {
            level: NoticeLevel::Info,
            text: "Pi started a new session. Turns before this one can no longer be rewound.".into(),
            data: Some(json!({ SESSION_SWITCH_KEY: { "from": previous, "to": session_id } })),
        })
        .await;
        self.emit(DriverEvent::SessionBound { session_id: session_id.to_string(), model: None }).await;
    }

    async fn withdraw_requests(&self) {
        let requests: Vec<_> = self.pending_approvals.lock().await.drain().map(|(id, _)| id).collect();
        for request_id in requests {
            let _ = self.child.write(&json!({ "type": "extension_ui_response", "id": request_id, "cancelled": true })).await;
            self.emit(DriverEvent::PermissionWithdrawn { request_id, cause: None }).await;
        }
        let requests: Vec<_> = self.pending_app_tools.lock().await.drain().map(|(id, _)| id).collect();
        for id in requests {
            let _ = self.child.write(&json!({ "type": "extension_ui_response", "id": id, "cancelled": true })).await;
        }
    }

    /// Map an OMP bash tool frame to a background process task and remember
    /// running jobs, whose completion arrives later as an `async-result`.
    async fn emit_omp_background_process(&self, frame: &Value) {
        if frame.get("toolName").and_then(Value::as_str) != Some("bash") {
            return;
        }
        let task = {
            let mut st = self.state.lock().await;
            let tool_call_id = frame.get("toolCallId").and_then(Value::as_str);
            if let (Some(id), Some(command)) = (tool_call_id, frame.pointer("/args/command").and_then(Value::as_str))
                && (st.bash_commands.contains_key(id) || st.bash_commands.len() < MAX_ACTIVE_TOOLS)
            {
                st.bash_commands.insert(id.to_string(), first_line(crate::background_command_label(command.trim_start())));
            }
            let known_command = tool_call_id.and_then(|id| st.bash_commands.get(id)).map(String::as_str);
            let Some(task) = omp_background_process(frame, known_command) else { return };
            if st.settled_background_tasks.contains(&task.id) {
                return;
            }
            let task_id = task.id.clone();
            let confirmed = st.background_jobs.values().any(|id| id == &task_id);
            if task.status.is_active() {
                if let Some(job_id) = &task.provider_thread_id {
                    st.unconfirmed_background_tasks.remove(&task_id);
                    if st.background_jobs.contains_key(job_id) || st.background_jobs.len() < MAX_ACTIVE_TOOLS {
                        st.background_jobs.insert(job_id.clone(), task_id);
                    }
                } else if !confirmed {
                    let generation = st.generation;
                    st.unconfirmed_background_tasks.insert(task_id, generation);
                }
            } else {
                st.unconfirmed_background_tasks.remove(&task_id);
                st.background_jobs.retain(|_, id| id != &task_id);
                st.settled_background_tasks.insert(task_id);
            }
            task
        };
        self.emit(DriverEvent::RuntimeTaskStarted(task)).await;
    }

    /// Complete the tracked background jobs named by `async-result` messages.
    /// Jobs already settled are skipped, so live and reconciled deliveries of
    /// the same message emit one completion.
    async fn settle_omp_jobs(&self, messages: &[Value]) {
        for message in messages.iter().filter(|message| is_omp_async_result(message)) {
            for outcome in omp_async_result_outcomes(message) {
                let Some(task_id) = ({
                    let mut st = self.state.lock().await;
                    let task_id = st.background_jobs.remove(&outcome.job_id);
                    if let Some(task_id) = &task_id {
                        st.unconfirmed_background_tasks.remove(task_id);
                        st.settled_background_tasks.insert(task_id.clone());
                    }
                    task_id
                }) else {
                    continue;
                };
                self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                    id: task_id,
                    status: Some(outcome.status),
                    detail: outcome.detail,
                    stats: outcome
                        .duration_ms
                        .map(|duration_ms| RuntimeTaskStats { duration_ms: Some(duration_ms), ..RuntimeTaskStats::default() }),
                    ..Default::default()
                }))
                .await;
            }
        }
    }

    /// Turn-end fallback for jobs still marked running. OMP forwards the
    /// `async-result` message live, but a job can also end without one: the
    /// agent may cancel it through `proc://` or read its result directly, and
    /// OMP then skips delivery. Once OMP reports no pending async work, settle
    /// from the conversation's delivered results and stop the rest.
    async fn reconcile_omp_jobs(&self, generation: u64) {
        let unconfirmed: Vec<String> = {
            let mut st = self.state.lock().await;
            let tasks = st
                .unconfirmed_background_tasks
                .iter()
                .filter_map(|(task_id, task_generation)| (*task_generation == generation).then_some(task_id.clone()))
                .collect::<Vec<_>>();
            for task_id in &tasks {
                st.unconfirmed_background_tasks.remove(task_id);
                st.settled_background_tasks.insert(task_id.clone());
            }
            tasks
        };
        for task_id in unconfirmed {
            self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                detail: Some("Oh My Pi ended the turn before confirming this background job".into()),
                ..DriverRuntimeTaskUpdate::status(task_id, RuntimeTaskStatus::Stopped)
            }))
            .await;
        }

        let tracked: Vec<String> = self.state.lock().await.background_jobs.keys().cloned().collect();
        if tracked.is_empty() {
            return;
        }
        let Ok(state) = self.call_with_timeout("get_state", &mut json!({}), std::time::Duration::from_secs(2)).await else { return };
        if state.get("hasPendingAsyncWork").and_then(Value::as_bool) != Some(false) {
            return;
        }
        // `get_branch_messages` lists only user entries; the delivered results
        // are custom messages in the agent's context.
        if let Ok(data) = self.call_with_timeout("get_messages", &mut json!({}), std::time::Duration::from_secs(5)).await
            && let Some(messages) = data.get("messages").and_then(Value::as_array)
        {
            self.settle_omp_jobs(messages).await;
        }
        // Only jobs seen before the idle check: a new turn may already have
        // started another one.
        for job_id in tracked {
            let Some(task_id) = ({
                let mut st = self.state.lock().await;
                let task_id = st.background_jobs.remove(&job_id);
                if let Some(task_id) = &task_id {
                    st.settled_background_tasks.insert(task_id.clone());
                }
                task_id
            }) else {
                continue;
            };
            self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                detail: Some("Oh My Pi no longer reports this background job".into()),
                ..DriverRuntimeTaskUpdate::status(task_id, RuntimeTaskStatus::Stopped)
            }))
            .await;
        }
    }

    async fn cancel_native_work(self: &Arc<Self>) -> Result<()> {
        // These messages must be sent independently: abort() may wait for work
        // whose completion requires cancelling retry backoff or a queued input.
        if self.flavor == Flavor::Pi {
            // The notice about what it cleared follows on its own.
            drop(self.clear_native_queue().await?);
            self.child.write(&json!({ "type": "abort_retry", "id": Uuid::new_v4().to_string() })).await?;
        }
        self.child.write(&json!({ "type": "abort", "id": Uuid::new_v4().to_string() })).await
    }

    /// Clear Pi's queue of steers it has not read yet, and tell the user what was
    /// thrown away. Pi answered each of those steers with `disposition: "queued"`,
    /// and Koko counted them delivered then. The answer to `clear_queue` lists
    /// them; Pi before 0.84.4 rejects the command, and then nothing is reported.
    async fn clear_native_queue(self: &Arc<Self>) -> Result<tokio::task::JoinHandle<()>> {
        let id = Uuid::new_v4().simple().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);
        if let Err(error) = self.child.write(&json!({ "type": "clear_queue", "id": id })).await {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        let session = self.clone();
        Ok(tokio::spawn(async move {
            match tokio::time::timeout(std::time::Duration::from_secs(2), rx).await {
                Ok(Ok(Ok(cleared))) => {
                    let steered = std::mem::take(&mut session.state.lock().await.steered);
                    if let Some(notice) = cleared_queue_notice(&cleared, &steered) {
                        session.emit(notice).await;
                    }
                }
                Ok(_) => {}
                Err(_) => {
                    session.pending.lock().await.remove(&id);
                }
            }
        }))
    }

    async fn handle_ui_request(self: &Arc<Self>, v: &Value) {
        let Some(id) = v.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 128) else {
            return;
        };
        let id = id.to_string();
        let method = v.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let title = v.get("title").and_then(|t| t.as_str()).unwrap_or("").to_string();
        if self.extension.is_some() {
            if let Some(request) = extension::parse_permission_request(&title) {
                match request {
                    Ok(request) if method == "select" => {
                        let event = DriverEvent::PermissionRequest {
                            request_id: id.clone(),
                            tool_call_id: Some(request.tool_call_id),
                            summary: crate::summarize_tool_call(&request.tool_name, &request.input),
                            tool_name: request.tool_name,
                            input: request.input,
                            suggestions: vec![],
                        };
                        self.register_permission(id, "koko_tool".into(), event, v.get("timeout").and_then(Value::as_u64)).await;
                    }
                    _ => {
                        let _ = self.child.write(&json!({"type":"extension_ui_response","id":id,"cancelled":true})).await;
                    }
                }
                return;
            }
            if let Some(request) = extension::parse_app_tool_request(&title) {
                let st = self.state.lock().await;
                let allowed = st.active && !st.closed && !st.aborted;
                let generation = st.generation;
                drop(st);
                if let Ok(request) = request
                    && method == "input"
                    && allowed
                    && self.app_tool_names.contains(&request.name)
                {
                    let mut pending = self.pending_app_tools.lock().await;
                    if pending.len() < 16 && !pending.contains_key(&id) {
                        pending.insert(id.clone(), generation);
                        drop(pending);
                        self.emit(DriverEvent::AppToolRequest { request_id: id.clone(), name: request.name, arguments: request.arguments })
                            .await;
                        // The daemon owns app-tool deadlines, including time spent on a person's
                        // card. A second timer here cancelled long waits after only 30 seconds.
                        return;
                    }
                }
                let _ = self.child.write(&json!({"type":"extension_ui_response","id":id,"cancelled":true})).await;
                return;
            }
        }
        match method {
            "select" if title.starts_with("Allow tool:") => {
                let mut lines = title.lines();
                let tool_name = lines.next().unwrap_or("").trim_start_matches("Allow tool:").trim().to_string();
                let mut input = serde_json::Map::new();
                for l in lines {
                    if let Some((k, val)) = l.split_once(':') {
                        input.insert(k.trim().to_lowercase(), Value::String(val.trim().to_string()));
                    }
                }
                let summary = match input.get("command").and_then(|c| c.as_str()) {
                    Some(c) => format!("run: {}", c.chars().take(120).collect::<String>()),
                    None => format!("{tool_name}: {}", input.values().filter_map(|v| v.as_str()).next().unwrap_or("")),
                };
                let event = DriverEvent::PermissionRequest {
                    request_id: id.clone(),
                    tool_call_id: None,
                    tool_name: tool_name.clone(),
                    input: Value::Object(input),
                    summary,
                    suggestions: vec![],
                };
                self.register_permission(id, tool_name, event, v.get("timeout").and_then(Value::as_u64)).await;
            }
            "select" | "confirm" | "input" | "editor" => {
                let kind = format!("ui_{method}");
                let event = DriverEvent::PermissionRequest {
                    request_id: id.clone(),
                    tool_call_id: None,
                    tool_name: kind.clone(),
                    input: v.clone(),
                    summary: title,
                    suggestions: vec![],
                };
                self.register_permission(id, kind, event, v.get("timeout").and_then(Value::as_u64)).await;
            }
            "notify" => {
                let level = match v.get("notifyType").and_then(|t| t.as_str()) {
                    Some("error") => NoticeLevel::Error,
                    Some("warning") => NoticeLevel::Warning,
                    _ => NoticeLevel::Info,
                };
                self.emit(DriverEvent::Notice {
                    level,
                    text: v.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string(),
                    data: None,
                })
                .await;
            }
            _ => {}
        }
    }

    async fn register_permission(self: &Arc<Self>, id: String, kind: String, event: DriverEvent, timeout: Option<u64>) {
        let Ok(permit) = self.events.reserve().await else {
            self.cancel_ui_request(&id).await;
            return;
        };
        let nonce = Uuid::new_v4();
        let registered = {
            // Stop takes this lock before withdrawing requests. Holding it
            // through insertion and the non-async event send makes the two
            // operations one ordered registration boundary.
            let state = self.state.lock().await;
            if !permission_state_available(&state) {
                false
            } else {
                let mut pending = self.pending_approvals.lock().await;
                if pending.len() >= MAX_PENDING_APPROVALS || pending.contains_key(&id) {
                    false
                } else {
                    pending.insert(id.clone(), PendingApproval { kind, nonce });
                    permit.send(event);
                    true
                }
            }
        };
        if registered {
            self.expire_permission(id, nonce, timeout);
        } else {
            self.cancel_ui_request(&id).await;
        }
    }

    async fn cancel_ui_request(&self, id: &str) {
        let _ = self.child.write(&json!({"type":"extension_ui_response","id":id,"cancelled":true})).await;
    }

    fn expire_permission(self: &Arc<Self>, id: String, nonce: Uuid, timeout: Option<u64>) {
        // Pi treats a `timeout` of 0 as "no timeout", not "expire now".
        if let Some(timeout) = timeout.filter(|timeout| *timeout > 0) {
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(timeout)).await;
                let Some(session) = weak.upgrade() else { return };
                let Ok(permit) = session.events.reserve().await else { return };
                let expired = {
                    let state = session.state.lock().await;
                    if !permission_state_available(&state) {
                        false
                    } else {
                        let mut pending = session.pending_approvals.lock().await;
                        if pending.get(&id).is_some_and(|approval| approval.nonce == nonce) {
                            pending.remove(&id);
                            permit.send(DriverEvent::PermissionWithdrawn { request_id: id.clone(), cause: Some("timed out".into()) });
                            true
                        } else {
                            false
                        }
                    }
                };
                if expired {
                    session.cancel_ui_request(&id).await;
                }
            });
        }
    }
}

/// What the user sent in a steer Pi queued. Pi expands skills and templates in its own copy
/// (`<skill …>…</skill>\n\n` plus the user's text), so the user's text is the end of Pi's.
struct SteerLog {
    /// The user's words as Koko passed them on, without the `/skill:` prefixes Pi expands
    /// into whole files, capped. Image-only steers read as `[image]`.
    shown: String,
    /// The end of those words, what Pi's copy ends with. Empty for an image-only steer.
    tail: String,
}

impl SteerLog {
    fn new(message: &UserMessage) -> Self {
        let text = prompt_text(message);
        let mut rest = text.as_str();
        while let Some(after) = rest.strip_prefix("/skill:") {
            rest = after.split_once(char::is_whitespace).map_or("", |(_, tail)| tail);
        }
        let rest = rest.trim();
        let tail: Vec<char> = rest.chars().rev().take(MAX_STEER_TAIL_CHARS).collect();
        Self {
            shown: if rest.is_empty() { "[image]".into() } else { rest.chars().take(MAX_CLEARED_TEXT_CHARS).collect() },
            tail: tail.into_iter().rev().collect(),
        }
    }

    /// Whether `pi_text` is exactly this steer, with nothing expanded before it.
    fn is_exact_copy_in(&self, pi_text: &str) -> bool {
        pi_text.trim() == self.tail
    }

    /// Whether `pi_text`, Pi's copy of a queued message, is this steer.
    fn is_copy_in(&self, pi_text: &str) -> bool {
        let pi_text = pi_text.trim();
        if self.tail.is_empty() {
            return pi_text.is_empty();
        }
        // The words follow the expanded part after a blank line, never continue a word of it.
        pi_text.strip_suffix(self.tail.as_str()).is_some_and(|before| before.is_empty() || before.ends_with(char::is_whitespace))
    }
}

/// Pi's copy of a message nobody here sent (an extension queued it), as the user would read
/// it: without the skill files Pi expands into its copy, and capped.
fn pi_text_for_display(pi_text: &str) -> String {
    let mut out = String::new();
    let mut rest = pi_text;
    while let Some(start) = rest.find("<skill ") {
        out.push_str(&rest[..start]);
        match rest[start..].find("</skill>") {
            Some(end) => rest = &rest[start + end + "</skill>".len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    let out = out.trim();
    if out.is_empty() { "[image]".into() } else { out.chars().take(MAX_CLEARED_TEXT_CHARS).collect() }
}

/// The notice for the messages Pi had not read when the turn was interrupted. `cleared` is the
/// answer to `clear_queue`: Pi's own copy of each, oldest first. A copy that ends with what a
/// steer of this turn said is quoted in the user's words; one nobody here sent (an extension
/// queued it, or Pi expanded a template) is quoted from Pi's copy.
fn cleared_queue_notice(cleared: &Value, steered: &[SteerLog]) -> Option<DriverEvent> {
    let queued: Vec<&str> = ["steering", "followUp"]
        .iter()
        .filter_map(|key| cleared.get(key).and_then(Value::as_array))
        .flatten()
        .map(|item| item.as_str().unwrap_or(""))
        .collect();
    let count = queued.len();
    if count == 0 {
        return None;
    }
    // Pi reads steers oldest first, so what is left in its queue is the newest. Match from the
    // newest end, each steer once, and prefer a copy that is exactly the steer over one that
    // only ends with it ("yes" is the end of "say yes").
    let mut end = steered.len();
    let mut quoted: Vec<String> = Vec::with_capacity(count);
    for pi_text in queued.iter().rev() {
        let found = steered[..end]
            .iter()
            .rposition(|steer| steer.is_exact_copy_in(pi_text))
            .or_else(|| steered[..end].iter().rposition(|steer| steer.is_copy_in(pi_text)));
        match found {
            Some(index) => {
                quoted.push(steered[index].shown.clone());
                end = index;
            }
            None => quoted.push(pi_text_for_display(pi_text)),
        }
    }
    quoted.reverse();
    let shown = &quoted[quoted.len().saturating_sub(MAX_CLEARED_MESSAGES)..];
    let mut text = format!(
        "Pi had not read {count} queued {} when the turn was interrupted. Send again if you still want {}:",
        plural(count, "message", "messages"),
        if count == 1 { "it" } else { "them" }
    );
    for message in shown {
        text.push_str("\n> ");
        text.push_str(&message.replace('\n', "\n> "));
    }
    if count > shown.len() {
        text.push_str(&format!("\n…and {} more", count - shown.len()));
    }
    Some(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: Some(json!({ "clearedQueue": shown })) })
}

fn plural<'a>(count: usize, one: &'a str, many: &'a str) -> &'a str {
    if count == 1 { one } else { many }
}

/// The user entry a turn started at: the first one after `baseline`, the newest user
/// entry when the previous turn ended. A steer adds later entries to the same turn.
/// Without a baseline, or when it is gone, the newest entry is the best guess.
fn turn_anchor(entries: &[String], baseline: Option<&Option<String>>) -> Option<String> {
    match baseline {
        Some(Some(previous)) => match entries.iter().position(|entry| entry == previous) {
            Some(index) => entries.get(index + 1).cloned(),
            None => entries.last().cloned(),
        },
        Some(None) => entries.first().cloned(),
        None => entries.last().cloned(),
    }
}

fn permission_state_available(state: &State) -> bool {
    !state.aborted && !state.closed
}

/// Unknown strings stay `Running`: OMP also reports non-terminal states such
/// as `started`, and ending a live task early is worse than a late update.
fn omp_runtime_status(status: &str) -> RuntimeTaskStatus {
    match status {
        "pending" => RuntimeTaskStatus::Pending,
        "completed" => RuntimeTaskStatus::Completed,
        "failed" | "error" | "timedOut" | "timed_out" | "timeout" => RuntimeTaskStatus::Failed,
        "aborted" | "cancelled" | "canceled" | "stopped" => RuntimeTaskStatus::Stopped,
        "waiting" | "idle" | "parked" => RuntimeTaskStatus::Waiting,
        _ => RuntimeTaskStatus::Running,
    }
}

/// A Pi or Oh My Pi retry wait, in the words a person reads. Both report
/// `attempt`, `maxAttempts`, and `delayMs` on `auto_retry_start`; the wait
/// and attempt lead so the clipped reason never pushes them off the line,
/// and the same fields ride in the notice data for the live countdown.
/// A frame missing the attempt or the delay keeps the plain notice as it was.
fn retry_notice(frame: &Value, reason: &str) -> (String, Value) {
    let reason = if reason.trim().is_empty() { "provider error" } else { reason };
    let attempt = frame.get("attempt").and_then(Value::as_u64).filter(|attempt| *attempt > 0);
    let delay_ms = frame.get("delayMs").and_then(Value::as_u64);
    let (Some(attempt), Some(delay_ms)) = (attempt, delay_ms) else {
        return (format!("retrying ({reason})"), crate::retry_notice_data(reason));
    };
    let max = frame.get("maxAttempts").and_then(Value::as_u64).filter(|max| *max >= attempt);
    let wait = match delay_ms {
        0 => "now".to_string(),
        ms if ms < 1_000 => "in under a second".to_string(),
        ms if ms < 60_000 => format!("in {} s", ms.div_ceil(1_000)),
        ms => format!("in {} min", ms.div_ceil(60_000)),
    };
    let of = max.map(|max| format!(" of {max}")).unwrap_or_default();
    let reason_line = first_line(reason);
    let mut data = crate::retry_notice_data(reason);
    let mut retry = json!({ "attempt": attempt, "retry_delay_ms": delay_ms });
    if let Some(max) = max {
        retry["max_retries"] = json!(max);
    }
    data["retry"] = retry;
    (format!("Retrying {wait} (attempt {attempt}{of}): {reason_line}"), data)
}

fn first_line(value: &str) -> String {
    value.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or(value).chars().take(120).collect()
}

/// Normalize OMP's dedicated RPC subagent frames. `RuntimeTaskStarted` is used
/// as an upsert carrier for both snapshots and progress; the daemon preserves
/// the original start time and emits the appropriate durable update event.
fn omp_subagent_task(frame: &Value) -> Option<DriverRuntimeTask> {
    let payload = frame.get("payload")?;
    let progress = payload.get("progress");
    let id = progress.and_then(|value| value.get("id")).or_else(|| payload.get("id")).and_then(Value::as_str)?.to_string();
    let agent =
        payload.get("agent").or_else(|| progress.and_then(|value| value.get("agent"))).and_then(Value::as_str).unwrap_or("subagent");
    let status = progress
        .and_then(|value| value.get("status"))
        .or_else(|| payload.get("status"))
        .and_then(Value::as_str)
        .map(omp_runtime_status)
        .unwrap_or(RuntimeTaskStatus::Running);
    let title = payload
        .get("task")
        .or_else(|| progress.and_then(|value| value.get("task")))
        .or_else(|| payload.get("description"))
        .or_else(|| progress.and_then(|value| value.get("description")))
        .or_else(|| payload.get("assignment"))
        .and_then(Value::as_str)
        .map(first_line)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("{agent} subagent"));
    let detail = progress
        .and_then(|value| value.get("lastIntent"))
        .or_else(|| payload.get("assignment"))
        .and_then(Value::as_str)
        .map(first_line)
        .filter(|value| !value.is_empty());
    let last_tool_name = progress.and_then(|value| value.get("currentTool")).and_then(Value::as_str).map(str::to_string);
    let stats = RuntimeTaskStats {
        token_count: progress.and_then(|value| value.get("tokens")).and_then(Value::as_u64),
        tool_uses: progress.and_then(|value| value.get("toolCount")).and_then(Value::as_u64),
        duration_ms: progress.and_then(|value| value.get("durationMs")).and_then(Value::as_u64),
        cpu_percent: None,
        rss_kb: None,
    };
    let model = progress.and_then(|value| value.get("resolvedModel")).and_then(Value::as_str).map(str::to_string);

    Some(DriverRuntimeTask {
        id: format!("omp-agent:{id}"),
        kind: RuntimeTaskKind::Agent,
        status,
        title,
        detail,
        provider_type: Some(format!("subagent:{agent}")),
        parent_id: None,
        tool_call_id: payload.get("parentToolCallId").and_then(Value::as_str).map(str::to_string),
        provider_thread_id: Some(id),
        model,
        effort: None,
        backgrounded: payload.get("detached").and_then(Value::as_bool).unwrap_or(false),
        last_tool_name,
        usage: None,
        stats,
        // OMP exposes observation and transcripts over RPC, but targeted
        // cancellation/backgrounding remains a model-facing `hub` operation.
        capabilities: RuntimeTaskCapabilities::default(),
    })
}

/// `known_command` is the command from an earlier frame of the same call;
/// `tool_execution_end` carries no `args`.
fn omp_background_process(frame: &Value, known_command: Option<&str>) -> Option<DriverRuntimeTask> {
    if frame.get("toolName").and_then(Value::as_str)? != "bash" {
        return None;
    }
    let args = frame.get("args").unwrap_or(&Value::Null);
    let async_details = frame
        .pointer("/partialResult/details/async")
        .or_else(|| frame.pointer("/result/details/async"))
        .or_else(|| frame.pointer("/details/async"));
    let explicitly_async = args.get("async").and_then(Value::as_bool) == Some(true);
    if async_details.is_none() && !explicitly_async {
        return None;
    }
    let tool_call_id = frame.get("toolCallId").and_then(Value::as_str)?.to_string();
    let async_state = async_details.and_then(|value| value.get("state")).and_then(Value::as_str).unwrap_or("running");
    let provider_thread_id = async_details.and_then(|value| value.get("jobId")).and_then(Value::as_str).map(str::to_string);
    let status = match (provider_thread_id.is_some(), omp_runtime_status(async_state)) {
        (false, status) if status.is_active() => RuntimeTaskStatus::Pending,
        (_, status) => status,
    };
    let command = args
        .get("command")
        .and_then(Value::as_str)
        .map(|command| first_line(crate::background_command_label(command.trim_start())))
        .filter(|value| !value.is_empty())
        .or_else(|| known_command.filter(|value| !value.is_empty()).map(str::to_string));
    let detail_root = frame.pointer("/partialResult/details").or_else(|| frame.pointer("/result/details")).or_else(|| frame.get("details"));
    let stats = RuntimeTaskStats {
        token_count: None,
        tool_uses: None,
        duration_ms: detail_root.and_then(|value| value.get("durationMs").or_else(|| value.get("elapsedMs"))).and_then(Value::as_u64),
        cpu_percent: None,
        rss_kb: None,
    };

    Some(DriverRuntimeTask {
        id: format!("tool:{tool_call_id}"),
        kind: RuntimeTaskKind::Process,
        status,
        title: command.unwrap_or_else(|| "Background process".into()),
        detail: None,
        provider_type: Some("bash".into()),
        parent_id: None,
        tool_call_id: Some(tool_call_id),
        provider_thread_id,
        model: None,
        effort: None,
        backgrounded: true,
        last_tool_name: None,
        usage: None,
        stats,
        capabilities: RuntimeTaskCapabilities::default(),
    })
}

fn is_omp_async_result(message: &Value) -> bool {
    message.get("customType").and_then(Value::as_str) == Some("async-result")
        && (message.get("role").and_then(Value::as_str) == Some("custom")
            || matches!(message.get("type").and_then(Value::as_str), Some("custom" | "custom_message")))
}

#[derive(Debug, PartialEq)]
struct OmpJobOutcome {
    job_id: String,
    status: RuntimeTaskStatus,
    detail: Option<String>,
    duration_ms: Option<u64>,
}

/// Outcomes of the jobs named in an OMP `async-result` message.
///
/// OMP 18.4 lists each job's id, label, and duration, but not the job
/// manager's final status, and its notice says "has completed" even after a
/// timeout. Structured status fields win if a later OMP adds them. Otherwise
/// the job's section of the notice is searched for the whole-line status
/// markers OMP's bash tool appends itself: `[Command timed out ...]` and
/// `Command exited with code N` mean failed, `[Command aborted]` stopped.
/// Ordinary output rarely matches those exact lines. A notice OMP truncated
/// before its trailer reads as completed.
fn omp_async_result_outcomes(message: &Value) -> Vec<OmpJobOutcome> {
    let jobs = message.pointer("/details/jobs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let text = match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks.iter().filter_map(crate::assistant_block_text).collect(),
        _ => String::new(),
    };
    jobs.iter()
        .filter_map(|job| {
            let job_id = job.get("jobId").and_then(Value::as_str)?.to_string();
            let structured = job
                .get("status")
                .or_else(|| job.get("state"))
                .and_then(Value::as_str)
                .map(omp_runtime_status)
                .filter(|status| !status.is_active())
                .or_else(|| (job.get("timedOut").and_then(Value::as_bool) == Some(true)).then_some(RuntimeTaskStatus::Failed))
                .or_else(|| {
                    job.get("exitCode")
                        .and_then(Value::as_i64)
                        .map(|code| if code == 0 { RuntimeTaskStatus::Completed } else { RuntimeTaskStatus::Failed })
                });
            let (status, detail) = match structured {
                Some(status) => (status, None),
                None => omp_bash_outcome(omp_job_section(&text, &job_id, jobs.len())),
            };
            Some(OmpJobOutcome { job_id, status, detail, duration_ms: job.get("durationMs").and_then(Value::as_u64) })
        })
        .collect()
}

/// A single-job notice is all one result. A batch gives each job a
/// `── Job {id} ({label}) ──` header; labels are commands and may span lines.
fn omp_job_section<'a>(text: &'a str, job_id: &str, jobs: usize) -> &'a str {
    if jobs <= 1 {
        return text;
    }
    let header = format!("── Job {job_id} ");
    let Some(start) = text.match_indices(&header).map(|(index, _)| index).find(|index| *index == 0 || text[..*index].ends_with('\n'))
    else {
        return "";
    };
    let body = &text[start..];
    let body = body.find(" ──\n").map_or("", |end| &body[end + " ──\n".len()..]);
    body.find("\n── Job ").map_or(body, |end| &body[..end])
}

fn omp_bash_outcome(section: &str) -> (RuntimeTaskStatus, Option<String>) {
    let mut outcome = (RuntimeTaskStatus::Completed, None);
    for line in section.lines().map(str::trim) {
        let bracketed = line.strip_prefix('[').and_then(|line| line.strip_suffix(']'));
        if bracketed.is_some_and(|marker| marker == "Command timed out" || marker.starts_with("Command timed out after ")) {
            return (RuntimeTaskStatus::Failed, bracketed.map(first_line));
        }
        if line.strip_prefix("Command exited with code ").and_then(|code| code.parse::<i64>().ok()).is_some_and(|code| code != 0) {
            return (RuntimeTaskStatus::Failed, Some(line.to_string()));
        }
        let marker = bracketed.unwrap_or(line);
        if matches!(marker, "Command aborted" | "Command cancelled") {
            outcome = (RuntimeTaskStatus::Stopped, Some(marker.to_string()));
        }
    }
    outcome
}

fn tool_preview(result: &Value) -> String {
    let mut text = String::new();
    for block in result.get("content").and_then(Value::as_array).into_iter().flatten() {
        if block["type"] != "text" {
            continue;
        }
        let value = block.get("text").and_then(Value::as_str).unwrap_or("");
        let remaining = MAX_TOOL_PREVIEW_BYTES.saturating_sub(text.len());
        let mut end = remaining.min(value.len());
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        text.push_str(&value[..end]);
        if text.len() == MAX_TOOL_PREVIEW_BYTES {
            break;
        }
    }
    text
}

fn images(message: &UserMessage) -> Vec<Value> {
    message
        .parts
        .iter()
        .filter_map(|p| match p {
            ContentPart::Image { media_type, data } => Some(json!({ "type": "image", "data": data, "mimeType": media_type })),
            _ => None,
        })
        .collect()
}

fn prompt_text(message: &UserMessage) -> String {
    let mut out = String::new();
    let mut skills = Vec::new();
    for part in &message.parts {
        match part {
            ContentPart::Text { text } => out.push_str(text),
            ContentPart::FileMention { path } => {
                out.push('@');
                out.push_str(path);
            }
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                out.push_str(&thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()));
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                out.push_str(&pull_request_reference_text(owner, repo, *number, url, title));
            }
            ContentPart::Skill { name, .. } => {
                if !name.is_empty() && !name.chars().any(char::is_whitespace) && !skills.contains(name) {
                    skills.push(name.clone());
                }
            }
            ContentPart::Mention { name, .. } => {
                out.push('@');
                out.push_str(name);
            }
            ContentPart::Image { .. } | ContentPart::Media { .. } => out.push_str("[image]"),
            ContentPart::Audio { name, .. } => out.push_str(&format!("[attached audio: {}]", name.as_deref().unwrap_or("recording"))),
            ContentPart::Attachment { name, .. } => {
                out.push('[');
                out.push_str(name);
                out.push(']');
            }
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(text) = part.orchestration_text() {
                    out.push_str(&text);
                }
            }
        }
    }
    if skills.is_empty() {
        out
    } else {
        format!("{} {}", skills.into_iter().map(|name| format!("/skill:{name}")).collect::<Vec<_>>().join(" "), out)
    }
}

#[async_trait]
impl AgentSession for Handle {
    fn pid(&self) -> Option<u32> {
        self.0.child.pid()
    }
    async fn compact(&self) -> Result<()> {
        let admitted_at = self.0.admission_revision().await;
        self.0.wait_initialized().await?;
        let _gate = self.0.command_gate.lock().await;
        let Some(generation) = self.0.begin_turn(true, admitted_at).await? else { return Ok(()) };
        // Pi rejects this compaction if one is already running, so a stale flag has nothing to wait for.
        self.0.state.lock().await.compacting = false;
        self.0.emit(DriverEvent::Notice { level: NoticeLevel::Info, text: "Compacting context…".into(), data: None }).await;
        let result = self.0.call("compact", json!({})).await;
        {
            let mut st = self.0.state.lock().await;
            if st.generation != generation {
                return result.map(|_| ());
            }
            st.prompt_pending = false;
            st.manual_compacting = false;
            if result.is_err() && !st.aborted {
                // Delivery failures are terminalized by the orchestrator. Do not
                // also publish a completion for the same failed compact request.
                st.active = false;
                st.settling = false;
                return result.map(|_| ());
            }
        }
        // Compaction's response is authoritative even without agent lifecycle frames.
        self.0.schedule_finish().await;
        Ok(())
    }

    async fn send_message(&self, _message_id: &str, message: &UserMessage) -> Result<()> {
        let s = &self.0;
        let admitted_at = s.admission_revision().await;
        s.wait_initialized().await?;
        let deadline = tokio::time::Instant::now() + COMPACTION_WAIT;
        let hold = s.claim_hold();
        let text = prompt_text(message);
        let handoff = s.flavor == Flavor::Omp && text.split_whitespace().next() == Some("/handoff");
        let mut params = if handoff {
            let instructions = text.trim_start_matches("/handoff").trim();
            if instructions.is_empty() { json!({}) } else { json!({ "customInstructions": instructions }) }
        } else {
            json!({ "message": text })
        };
        let imgs = images(message);
        if !imgs.is_empty() {
            params["images"] = Value::Array(imgs);
        }
        let mut turn: Option<u64> = None;
        let mut resent = false;
        let mut rejection = None;
        let (_gate, generation, result) = loop {
            // Wait for compaction before taking the gate, then look again under it: a steer, a
            // model change and Stop's own commands all need the gate, and none may queue behind
            // a prompt that is only waiting.
            let gate = loop {
                if s.flavor == Flavor::Pi && s.hold_for_compaction(&hold, admitted_at).await {
                    s.wait_for_compaction_end(admitted_at, deadline).await;
                }
                let gate = s.command_gate.lock().await;
                if s.flavor == Flavor::Pi && s.compaction_blocks(admitted_at, deadline).await {
                    continue;
                }
                hold.release();
                break gate;
            };
            let generation = match turn {
                Some(generation) => {
                    // Stop's commands need no gate, so one can land while this send waited for it.
                    // Look again now that the gate is ours, so a stopped prompt is never sent.
                    let withdrawn = {
                        let st = s.state.lock().await;
                        st.closed || st.aborted || st.admission_revision != admitted_at
                    };
                    if withdrawn && let Some(rejected) = rejection.take() {
                        hold.release();
                        break (None, generation, rejected);
                    }
                    generation
                }
                None => {
                    let Some(generation) = s.begin_turn(false, admitted_at).await? else { return Ok(()) };
                    s.state.lock().await.native_command =
                        text.strip_prefix('/').and_then(|text| text.split_whitespace().next()).map(str::to_owned);
                    turn = Some(generation);
                    generation
                }
            };
            let result = s.call(if handoff { "handoff" } else { "prompt" }, params.clone()).await;
            if s.flavor == Flavor::Pi && !resent && matches!(&result, Err(error) if error.to_string().contains(COMPACTING_PROMPT_REJECTION))
            {
                // Compaction began before Pi read the prompt. Send it again once it ends, unless
                // Stop or a closed session came first. The gate is let go of for the wait, with
                // the hold set before, so a steer is refused and Stop never waits behind this send.
                hold.set(PromptHold::Waiting);
                drop(gate);
                s.wait_for_compaction_end(admitted_at, deadline).await;
                let withdrawn = {
                    let st = s.state.lock().await;
                    st.closed || st.aborted || st.admission_revision != admitted_at || st.generation != generation
                };
                if !withdrawn {
                    resent = true;
                    rejection = Some(result);
                    continue;
                }
                hold.release();
                break (None, generation, result);
            }
            break (Some(gate), generation, result);
        };
        drop(hold);
        let (no_run, interrupted, open) = {
            let mut st = s.state.lock().await;
            if st.generation != generation {
                return result.map(|_| ());
            }
            st.prompt_pending = false;
            if result.is_err() && !st.aborted {
                st.active = false;
                st.settling = false;
            }
            (!st.native_started, st.aborted, !st.closed)
        };
        if result.is_err() && interrupted {
            if open {
                s.schedule_finish().await;
            }
            return Ok(());
        }
        let response = result?;
        // An agent-backed command acknowledges before agent_start; that ack is not completion.
        if response.get("agentInvoked").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        // Extension commands and input hooks may consume ordinary text too.
        // Confirm a runless acknowledgement against native state before completion.
        if no_run {
            let state = s.call("get_state", json!({})).await?;
            if state["isStreaming"] == false && state["isCompacting"] == false {
                s.schedule_finish().await;
            }
        }
        Ok(())
    }

    async fn steer(&self, _message_id: &str, message: &UserMessage) -> Result<()> {
        self.0.wait_initialized().await?;
        // The orchestrator holds the turn lock that Stop needs while this runs, so a steer
        // must not wait behind a prompt that is itself waiting for compaction.
        let held =
            || DriverError::Other(anyhow::anyhow!("Pi is compacting its context before it starts this turn. Queue the message instead."));
        if self.0.prompt_held() {
            return Err(held());
        }
        let _gate = self.0.command_gate.lock().await;
        // A prompt can take the hold while this steer waited for the gate it just let go of.
        if self.0.prompt_held() {
            return Err(held());
        }
        {
            let st = self.0.state.lock().await;
            // Compaction and settling pass, so the caller may try again; a turn that ended does not.
            let busy = "Pi is finishing or stopping this turn. Queue the message instead.";
            if !st.active || st.aborted || st.closed {
                return Err(DriverError::Unsupported(busy.into()));
            }
            if st.manual_compacting || st.settling {
                return Err(DriverError::Other(anyhow::anyhow!(busy)));
            }
        }
        let mut params = json!({ "message": prompt_text(message), "streamingBehavior": "steer" });
        let imgs = images(message);
        if !imgs.is_empty() {
            params["images"] = Value::Array(imgs);
        }
        // Pi atomically runs extension commands or steers the active run. Unlike
        // a bare `steer`, an input at the idle boundary cannot be orphaned.
        let response = self.0.call("prompt", params).await?;
        // An extension command or input handler that consumed the message queued nothing.
        if response.get("disposition").and_then(Value::as_str) == Some("queued") {
            let mut st = self.0.state.lock().await;
            if st.steered.len() >= MAX_STEER_LOG {
                st.steered.remove(0);
            }
            st.steered.push(SteerLog::new(message));
        }
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        {
            let mut st = self.0.state.lock().await;
            st.admission_revision = st.admission_revision.wrapping_add(1);
            st.aborted = true;
        }
        // A prompt held back for compaction ends its wait now, not when Pi's extensions let
        // the compaction finish.
        self.0.compaction_ended.notify_waiters();
        self.0.withdraw_requests().await;
        self.0.cancel_native_work().await
    }

    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()> {
        self.0.wait_initialized().await?;
        let _gate = self.0.command_gate.lock().await;
        if self.0.state.lock().await.closed {
            return Err(DriverError::ProcessExited("Pi session is closed; send again to resume".into()));
        }
        if self.0.flavor == Flavor::Omp {
            return Err(DriverError::Unsupported("approval mode is fixed when the agent starts; start a new thread to change it".into()));
        }
        self.0.call("prompt", json!({ "message": extension::mode_command(mode)? })).await.map(|_| ())
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        self.0.wait_initialized().await?;
        let _gate = self.0.command_gate.lock().await;
        // A provider id can contain `/` as well as a model id, so the first slash is only a
        // guess. Use the split Pi itself reports for this selector when it has one.
        let reported =
            self.0.call("get_available_models", json!({})).await.ok().and_then(|data| models::split_reported_selector(&data, model));
        let Some((provider, model_id)) = reported.or_else(|| model.split_once('/').map(|(p, m)| (p.to_string(), m.to_string()))) else {
            return Err(DriverError::Unsupported(format!("models are named provider/model, got {model}")));
        };
        self.0.call("set_model", json!({ "provider": provider, "modelId": model_id })).await?;
        let state = self.0.call("get_state", json!({})).await?;
        self.0.update_model_state(&state).await;
        Ok(())
    }

    async fn set_effort(&self, effort: &str) -> Result<()> {
        self.0.wait_initialized().await?;
        let _gate = self.0.command_gate.lock().await;
        let level = if self.0.flavor == Flavor::Pi {
            let st = self.0.state.lock().await;
            let supported = models::model_supported_efforts(&st.model);
            if supported.is_empty() && effort.is_empty() {
                return Ok(());
            }
            let requested = if effort.is_empty() { st.default_effort.as_deref() } else { Some(effort) };
            let level = models::effective_effort(requested, &supported)
                .ok_or_else(|| DriverError::Unsupported("The selected Pi model does not expose thinking levels.".into()))?;
            if !effort.is_empty() && !supported.iter().any(|item| item == effort) {
                return Err(DriverError::Unsupported(format!("Pi model does not support thinking level {effort}. Choose a listed level.")));
            }
            level
        } else {
            effort.to_string()
        };
        self.0.call("set_thinking_level", json!({ "level": level })).await.map(|_| ())
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()> {
        let response = {
            // Stop takes the same state lock before withdrawing approvals. A
            // response either claims the live request first or observes the
            // stopped state; it cannot resurrect or answer a drained dialog.
            let state = self.0.state.lock().await;
            if !permission_state_available(&state) {
                return Err(DriverError::Protocol("Pi permission request belongs to a finished turn".into()));
            }
            let mut pending = self.0.pending_approvals.lock().await;
            let Some(approval) = pending.get(request_id) else {
                return Err(DriverError::Protocol(format!("no pending approval {request_id}")));
            };
            let response = if approval.kind == "koko_tool" {
                json!({
                    "type": "extension_ui_response",
                    "id": request_id,
                    "value": extension::permission_response(decision)?,
                })
            } else if approval.kind.starts_with("ui_") {
                let mut response = match decision {
                    ApprovalDecision::Submit { response } if response.is_object() => response.clone(),
                    ApprovalDecision::Deny { .. } => json!({ "cancelled": true }),
                    _ => return Err(DriverError::Protocol("this dialog needs an answer".into())),
                };
                response["type"] = json!("extension_ui_response");
                response["id"] = json!(request_id);
                response
            } else {
                let value = match decision {
                    ApprovalDecision::Submit { .. } => return Err(DriverError::Protocol("expected permission decision".into())),
                    ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways => "Approve",
                    ApprovalDecision::Deny { .. } => "Deny",
                };
                json!({ "type": "extension_ui_response", "id": request_id, "value": value })
            };
            pending.remove(request_id);
            response
        };
        self.0.child.write(&response).await
    }

    async fn respond_app_tool(&self, request_id: &str, result: std::result::Result<Value, String>) -> Result<()> {
        let generation = self
            .0
            .pending_app_tools
            .lock()
            .await
            .remove(request_id)
            .ok_or_else(|| DriverError::Protocol("Pi app tool request has expired".into()))?;
        let st = self.0.state.lock().await;
        if st.generation != generation || !st.active || st.aborted || st.closed {
            drop(st);
            return self.0.child.write(&json!({ "type": "extension_ui_response", "id": request_id, "cancelled": true })).await;
        }
        drop(st);
        let value = match result {
            Ok(data) => extension::encode_app_tool_result(true, Some(&data), None),
            Err(error) => extension::encode_app_tool_result(false, None, Some(&error)),
        };
        self.0.child.write(&json!({"type":"extension_ui_response","id":request_id,"value":value})).await
    }

    async fn close(&self) -> Result<()> {
        self.0.state.lock().await.closed = true;
        self.0.compaction_ended.notify_waiters();
        self.0.withdraw_requests().await;
        let _ = self.0.cancel_native_work().await;
        self.0.child.close().await;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// `omp models ls --json` from omp 18.16.0 signed in only to Google Antigravity
    /// (an isolated agent directory with one `google-antigravity` OAuth login).
    const OMP_ANTIGRAVITY_MODELS: &str = include_str!("../tests/fixtures/omp-models-antigravity.json");

    #[test]
    fn a_small_omp_window_scales_keep_recent_below_the_trigger_line() {
        let catalog = br#"{"models":[
            {"selector":"vendor/small-32k","provider":"vendor","name":"Small","contextWindow":32768},
            {"selector":"vendor/large","provider":"vendor","name":"Large","contextWindow":200000},
            {"selector":"vendor/tiny-16k","provider":"vendor","name":"Tiny","contextWindow":16384}
        ]}"#;
        omp_models_from_json(catalog).unwrap();
        // 32K window: reserve 16,384, trigger 16,384, default keep 20K
        // would starve output, so keep halves the trigger.
        assert_eq!(omp_compaction_overlay(Some("vendor/small-32k"), None, false), (None, Some(8192)));
        // Large window and unknown model: omp's defaults, untouched.
        assert_eq!(omp_compaction_overlay(Some("vendor/large"), None, false), (None, None));
        assert_eq!(omp_compaction_overlay(Some("vendor/never-seen"), None, false), (None, None));
        assert_eq!(omp_compaction_overlay(None, Some(100_000), false), (Some(100_000), None));
        // 16K window: the reserve eats the window, so the threshold halves
        // it and keep halves that trigger.
        assert_eq!(omp_compaction_overlay(Some("vendor/tiny-16k"), None, false), (Some(8192), Some(4096)));
        // An explicit user keep-recent value is respected, never scaled over.
        assert_eq!(omp_compaction_overlay(Some("vendor/small-32k"), None, true), (None, None));
        assert_eq!(omp_compaction_overlay(Some("vendor/tiny-16k"), None, true), (None, None));
    }

    #[tokio::test]
    async fn reply_helpers_use_the_selected_model_and_isolated_print_mode() {
        let root = tempfile::tempdir().unwrap();
        let binary = crate::test_process::binary().to_owned();
        let model = "vendor/small";
        let env = std::collections::BTreeMap::from([("FIXTURE_REPLY_MODEL".to_string(), model.to_string())]);
        for driver in [PiDriver::pi(), PiDriver::omp()] {
            let output = driver.one_shot_model(root.path(), "Example preview", Some(&binary), &env, Some(model)).await.unwrap();
            assert_eq!(output, r#"["Show changes","Run tests"]"#);
        }
    }

    #[test]
    fn omp_catalog_keeps_antigravity_models_and_their_efforts() {
        let models = omp_models_from_json(OMP_ANTIGRAVITY_MODELS.as_bytes()).unwrap();
        assert_eq!(models.len(), 21);
        let antigravity: Vec<_> = models.iter().filter(|model| model.provider.as_deref() == Some("google-antigravity")).collect();
        assert_eq!(antigravity.len(), 20);
        let gemini = models.iter().find(|model| model.id == "google-antigravity/gemini-3-pro").unwrap();
        assert_eq!(gemini.display_name, "Gemini 3 Pro");
        assert_eq!(gemini.efforts, ["low", "high"]);
        let opus = models.iter().find(|model| model.id == "google-antigravity/claude-opus-4-6").unwrap();
        assert_eq!(opus.efforts, ["minimal", "low", "medium", "high"]);
        // `"thinking": null` is a model without effort levels, not a parse failure.
        assert!(models.iter().find(|model| model.id == "google-antigravity/tab_flash_lite_preview").unwrap().efforts.is_empty());
        assert_eq!(omp_configured_providers(&models), ["google-antigravity"]);
    }

    #[test]
    fn omp_on_device_models_are_not_a_configured_provider() {
        // omp with no login or key on a Mac lists only Apple's on-device model.
        let bare = br#"{"models":[{"provider":"apple","kind":"chat","id":"on-device","selector":"apple/on-device","name":"Apple AFM 3 Core","reasoning":false,"thinking":null}]}"#;
        let models = omp_models_from_json(bare).unwrap();
        assert_eq!(models.len(), 1);
        assert!(omp_configured_providers(&models).is_empty());
        assert!(omp_configured_providers(&omp_models_from_json(br#"{"models":[]}"#).unwrap()).is_empty());
        assert!(omp_models_from_json(b"not json").is_none());
        assert!(omp_models_from_json(br#"{"error":"x"}"#).is_none());
    }

    #[test]
    fn omp_empty_or_unreadable_catalog_says_why() {
        let (models, reason) = omp_models_with_reason(Some(Vec::new()));
        assert!(models.is_empty());
        let reason = reason.expect("an empty list carries a reason");
        assert!(reason.contains("listed no models") && reason.contains("signed in") && reason.contains("refresh models"), "{reason}");

        let (models, reason) = omp_models_with_reason(None);
        assert!(models.is_empty());
        let reason = reason.expect("a failed read carries a reason");
        assert!(reason.contains("could not be listed") && reason.contains("configured model"), "{reason}");

        let listed =
            omp_models_from_json(br#"{"models":[{"provider":"apple","id":"on-device","selector":"apple/on-device","name":"Apple"}]}"#)
                .unwrap();
        let (models, reason) = omp_models_with_reason(Some(listed));
        assert_eq!(models.len(), 1);
        assert!(reason.is_none());
    }

    #[test]
    fn configured_app_tools_include_only_effective_supported_bridge_names() {
        let bridge = crate::NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: None,
            tools: ["koko_thread_read", "koko_thread_send", "unsupported_daemon_tool"]
                .into_iter()
                .map(|name| crate::NativeToolDefinition {
                    name: name.into(),
                    description: name.into(),
                    input_schema: json!({"type": "object"}),
                })
                .collect(),
            restrictions: crate::NativeToolRestrictions {
                allowed_tools: vec!["koko_thread_read".into(), "koko_thread_send".into(), "unsupported_daemon_tool".into()],
                denied_tools: vec!["koko_thread_send".into()],
                require_enforcement: false,
                allow_read_only_builtins: false,
                allowed_mcp_servers: Default::default(),
            },
        };
        assert_eq!(configured_app_tool_names(Some(&bridge)), HashSet::from(["koko_thread_read".into()]));
        assert_eq!(configured_app_tool_names(None), extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect());
    }

    #[tokio::test]
    async fn omp_agent_ack_waits_for_agent_start() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = Arc::new(PiSession {
            flavor: Flavor::Omp,
            child: child.clone(),
            events,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(State { native_command: Some("usage".into()), ..Default::default() }),
            ready: Mutex::new(None),
            initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
            command_gate: Mutex::new(()),
            extension: None,
            _compaction_overlay: None,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names: HashSet::new(),
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        });
        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
        let sending = tokio::spawn(async move {
            let result = handle.send_message("input", &UserMessage::text("/handoff next step")).await;
            (handle, result)
        });
        let request = tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        assert_eq!(request["type"], "handoff");
        assert_eq!(request["customInstructions"], "next step");
        session.handle_frame(json!({"type":"response","id":request["id"],"success":true,"data":{"agentInvoked":true}})).await;
        let (_handle, result) = tokio::time::timeout(Duration::from_secs(2), sending).await.unwrap().unwrap();
        result.unwrap();
        assert!(session.state.lock().await.active);
        assert!(rx.try_recv().is_err());
        session.handle_frame(json!({"type":"agent_start"})).await;
        assert!(session.state.lock().await.native_started);
        child.kill().await;
    }

    #[tokio::test]
    async fn omp_commands_and_local_output_are_preserved() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = Arc::new(PiSession {
            flavor: Flavor::Omp,
            child: child.clone(),
            events,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(State { native_command: Some("usage".into()), ..Default::default() }),
            ready: Mutex::new(None),
            initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
            command_gate: Mutex::new(()),
            extension: None,
            _compaction_overlay: None,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names: HashSet::new(),
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        });
        session.handle_frame(json!({"type":"available_commands_update","commands":[{"name":"usage","aliases":["limits"],"source":"builtin","input":{"hint":"account"},"subcommands":[{"name":"all"}]}]})).await;
        let Some(DriverEvent::CommandsUpdated(commands)) = rx.recv().await else { panic!("commands missing") };
        assert_eq!(commands[0].aliases, ["limits"]);
        assert_eq!(commands[0].input_hint.as_deref(), Some("account"));
        assert_eq!(commands[0].subcommands[0].name, "all");
        session.handle_frame(json!({"type":"command_output","text":"**Available:** \u{1b}[32m90%\u{1b}[0m"})).await;
        let Some(DriverEvent::MessageCompleted { text, .. }) = rx.recv().await else { panic!("output missing") };
        assert_eq!(text, "### omp · /usage\n\n**Available:** 90%");
        child.kill().await;
    }

    #[tokio::test]
    async fn manual_compaction_waits_for_native_response_for_both_flavors() {
        for flavor in [Flavor::Pi, Flavor::Omp] {
            let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
            let (events, mut rx) = mpsc::channel(8);
            let session = Arc::new(PiSession {
                flavor,
                child: child.clone(),
                events,
                pending: Mutex::new(HashMap::new()),
                pending_approvals: Mutex::new(HashMap::new()),
                state: Mutex::new(State::default()),
                ready: Mutex::new(None),
                initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
                command_gate: Mutex::new(()),
                extension: None,
                _compaction_overlay: None,
                pending_app_tools: Mutex::new(HashMap::new()),
                app_tool_names: extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect(),
                compaction_ended: tokio::sync::Notify::new(),
                prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
                hold_owners: std::sync::atomic::AtomicU64::new(0),
            });
            let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
            let task = tokio::spawn(async move {
                let result = handle.compact().await;
                (handle, result)
            });
            let request =
                tokio::time::timeout(Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
            assert_eq!(request["type"], "compact");
            assert!(!task.is_finished());
            assert!(matches!(rx.recv().await, Some(DriverEvent::Notice { .. })));
            assert!(rx.try_recv().is_err());
            session
                .pending
                .lock()
                .await
                .remove(request["id"].as_str().unwrap())
                .unwrap()
                .send(Ok(json!({"summary":"kept context"})))
                .unwrap();
            let (handle, result) = task.await.unwrap();
            result.unwrap();
            let answering = session.clone();
            let responder = tokio::spawn(async move {
                while let Some(request) = answering.child.lines.lock().await.recv().await {
                    if let Some(id) = request["id"].as_str()
                        && let Some(response) = answering.pending.lock().await.remove(id)
                    {
                        let data = if request["type"] == "get_state" {
                            json!({"isStreaming":false,"isCompacting":false})
                        } else {
                            json!({"messages":[]})
                        };
                        let _ = response.send(Ok(data));
                    }
                }
            });
            assert!(matches!(
                tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap(),
                Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. })
            ));
            handle.close().await.unwrap();
            responder.abort();
        }
    }

    #[tokio::test]
    async fn extension_dialogs_round_trip_for_pi_and_omp() {
        use super::*;
        for flavor in [Flavor::Pi, Flavor::Omp] {
            let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
            let (events, mut rx) = mpsc::channel(8);
            let session = Arc::new(PiSession {
                flavor,
                child: child.clone(),
                events,
                pending: Mutex::new(HashMap::new()),
                pending_approvals: Mutex::new(HashMap::new()),
                state: Mutex::new(State::default()),
                ready: Mutex::new(None),
                initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
                command_gate: Mutex::new(()),
                extension: None,
                _compaction_overlay: None,
                pending_app_tools: Mutex::new(HashMap::new()),
                app_tool_names: extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect(),
                compaction_ended: tokio::sync::Notify::new(),
                prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
                hold_owners: std::sync::atomic::AtomicU64::new(0),
            });
            let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(session.child.clone()));
            for (method, response) in [
                ("select", json!({"value":"Option B"})),
                ("confirm", json!({"confirmed":false})),
                ("input", json!({"value":"typed answer"})),
                ("editor", json!({"value":"line one\nline two"})),
            ] {
                session
                    .handle_ui_request(&json!({ "id": method, "method": method, "title": "Choose", "options": ["Option A", "Option B"] }))
                    .await;
                assert!(
                    matches!(rx.recv().await, Some(DriverEvent::PermissionRequest { tool_name, .. }) if tool_name == format!("ui_{method}"))
                );
                handle.respond_permission(method, &ApprovalDecision::Submit { response: response.clone() }).await.unwrap();
                let wire =
                    tokio::time::timeout(Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
                assert_eq!(wire["id"], method);
                assert_eq!(wire["type"], "extension_ui_response");
                for (key, value) in response.as_object().unwrap() {
                    assert_eq!(&wire[key], value);
                }
            }
            session.handle_ui_request(&json!({ "id":"timeout", "method":"input", "title":"Expires", "timeout": 1 })).await;
            let _ = rx.recv().await;
            assert!(
                matches!(
                    tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap(),
                    Some(DriverEvent::PermissionWithdrawn { cause: Some(cause), .. }) if cause == "timed out"
                ),
                "a timeout nobody confirmed keeps its cause, not a decline"
            );
            child.kill().await;
        }
    }
    use std::time::Duration;

    #[test]
    fn omp_model_discovery_budget_covers_a_cold_registry_refresh() {
        assert!(MODEL_DISCOVERY_TIMEOUT >= Duration::from_secs(10));
    }

    #[test]
    fn maps_omp_native_subagent_lifecycle_and_progress() {
        let started = omp_subagent_task(&json!({
            "type": "subagent_lifecycle",
            "payload": {
                "id": "QuietRiver",
                "index": 0,
                "agent": "scout",
                "agentSource": "bundled",
                "description": "Inspect provider parity",
                "status": "started",
                "sessionFile": "/tmp/QuietRiver.jsonl",
                "parentToolCallId": "tool-task-1",
                "detached": true
            }
        }))
        .expect("native OMP task");
        assert_eq!(started.id, "omp-agent:QuietRiver");
        assert_eq!(started.kind, RuntimeTaskKind::Agent);
        assert_eq!(started.status, RuntimeTaskStatus::Running);
        assert_eq!(started.title, "Inspect provider parity");
        assert_eq!(started.tool_call_id.as_deref(), Some("tool-task-1"));
        assert_eq!(started.provider_thread_id.as_deref(), Some("QuietRiver"));
        assert!(started.backgrounded);
        assert!(!started.capabilities.stop);

        let progress = omp_subagent_task(&json!({
            "type": "subagent_progress",
            "payload": {
                "index": 0,
                "agent": "scout",
                "agentSource": "bundled",
                "task": "Inspect every registered provider",
                "parentToolCallId": "tool-task-1",
                "detached": true,
                "progress": {
                    "id": "QuietRiver",
                    "index": 0,
                    "agent": "scout",
                    "agentSource": "bundled",
                    "status": "running",
                    "task": "Inspect every registered provider",
                    "currentTool": "grep",
                    "toolCount": 7,
                    "tokens": 1234,
                    "durationMs": 2500,
                    "recentTools": [],
                    "recentOutput": [],
                    "cost": 0.0
                }
            }
        }))
        .expect("native OMP progress");
        assert_eq!(progress.id, started.id);
        assert_eq!(progress.title, "Inspect every registered provider");
        assert_eq!(progress.last_tool_name.as_deref(), Some("grep"));
        assert_eq!(progress.stats.tool_uses, Some(7));
        assert_eq!(progress.stats.token_count, Some(1234));
        assert_eq!(progress.stats.duration_ms, Some(2500));
    }

    #[test]
    fn labels_omp_background_here_strings() {
        let frame = json!({
            "type": "tool_execution_update", "toolCallId": "shell", "toolName": "bash",
            "args": { "command": "@'\ninput\n'@ | python -" },
            "partialResult": { "details": { "async": { "state": "running", "jobId": "42", "type": "bash" } } }
        });
        assert_eq!(omp_background_process(&frame, None).unwrap().title, "python -");
    }

    #[test]
    fn maps_omp_managed_background_bash_updates() {
        let task = omp_background_process(
            &json!({
                "type": "tool_execution_update",
                "toolCallId": "tool-bash-1",
                "toolName": "bash",
                "args": { "command": "pnpm dev" },
                "partialResult": {
                    "details": {
                        "async": { "state": "running", "jobId": "job-42", "type": "bash" }
                    }
                }
            }),
            None,
        )
        .expect("managed background process");
        assert_eq!(task.id, "tool:tool-bash-1");
        assert_eq!(task.kind, RuntimeTaskKind::Process);
        assert_eq!(task.status, RuntimeTaskStatus::Running);
        assert_eq!(task.title, "pnpm dev");
        assert_eq!(task.provider_thread_id.as_deref(), Some("job-42"));
        assert!(task.backgrounded);
    }

    #[tokio::test]
    async fn omp_async_bash_without_job_id_is_pending_and_reconciles_at_turn_end() {
        let (events, mut rx) = mpsc::channel(16);
        let session = omp_session(
            Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()),
            events,
            State { generation: 4, active: true, ..State::default() },
        );
        let call = "call-missing-job";
        session
            .handle_frame(json!({
                "type": "tool_execution_update",
                "toolCallId": call,
                "toolName": "bash",
                "args": { "command": "sleep 30" },
                "partialResult": { "content": [], "details": { "async": { "state": "running", "type": "bash" } } }
            }))
            .await;

        let Some(DriverEvent::RuntimeTaskStarted(task)) = rx.recv().await else { panic!("pending task missing") };
        assert_eq!(task.id, format!("tool:{call}"));
        assert_eq!(task.status, RuntimeTaskStatus::Pending);
        assert!(task.provider_thread_id.is_none());
        assert_eq!(session.state.lock().await.unconfirmed_background_tasks.get(&task.id), Some(&4));

        session.reconcile_omp_jobs(4).await;
        let Some(DriverEvent::RuntimeTaskCompleted(update)) = rx.recv().await else { panic!("reconciled task missing") };
        assert_eq!(update.id, task.id);
        assert_eq!(update.status, Some(RuntimeTaskStatus::Stopped));
        assert!(session.state.lock().await.settled_background_tasks.contains(&task.id));

        // A delayed acknowledgement must not reopen the task after its turn ended.
        session
            .handle_frame(json!({
                "type": "tool_execution_update",
                "toolCallId": call,
                "toolName": "bash",
                "args": { "command": "sleep 30" },
                "partialResult": { "content": [], "details": { "async": { "state": "running", "jobId": "late-job", "type": "bash" } } }
            }))
            .await;
        assert!(rx.try_recv().is_err());
        assert!(session.state.lock().await.background_jobs.is_empty());
        session.child.kill().await;
    }

    #[tokio::test]
    async fn omp_async_bash_delayed_job_id_promotes_the_same_task() {
        let (events, mut rx) = mpsc::channel(16);
        let session = omp_session(
            Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()),
            events,
            State { generation: 5, active: true, ..State::default() },
        );
        let call = "call-delayed-job";
        for details in
            [json!({ "state": "running", "type": "bash" }), json!({ "state": "running", "jobId": "confirmed-job", "type": "bash" })]
        {
            session
                .handle_frame(json!({
                    "type": "tool_execution_update",
                    "toolCallId": call,
                    "toolName": "bash",
                    "args": { "command": "pnpm dev" },
                    "partialResult": { "content": [], "details": { "async": details } }
                }))
                .await;
        }

        let Some(DriverEvent::RuntimeTaskStarted(first)) = rx.recv().await else { panic!("pending task missing") };
        let Some(DriverEvent::RuntimeTaskStarted(second)) = rx.recv().await else { panic!("promoted task missing") };
        assert_eq!(first.id, second.id);
        assert_eq!(first.status, RuntimeTaskStatus::Pending);
        assert_eq!(second.status, RuntimeTaskStatus::Running);
        assert_eq!(second.provider_thread_id.as_deref(), Some("confirmed-job"));
        let state = session.state.lock().await;
        assert!(state.unconfirmed_background_tasks.is_empty());
        assert_eq!(state.background_jobs.get("confirmed-job"), Some(&second.id));
        drop(state);
        session.child.kill().await;
    }

    fn omp_session(child: Arc<NdjsonChild>, events: mpsc::Sender<DriverEvent>, state: State) -> Arc<PiSession> {
        Arc::new(PiSession {
            flavor: Flavor::Omp,
            child,
            events,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(state),
            ready: Mutex::new(None),
            initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
            command_gate: Mutex::new(()),
            extension: None,
            _compaction_overlay: None,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names: extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect(),
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        })
    }

    #[tokio::test]
    async fn one_hour_cache_writes_are_kept_as_a_subset_of_cache_writes() {
        let (events, _rx) = mpsc::channel(64);
        let session = omp_session(Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()), events, State::default());
        for usage in [
            json!({"input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 100, "cacheWrite1h": 40}),
            // A subset larger than its total is capped, never invented.
            json!({"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 10, "cacheWrite1h": 99}),
            // No one-hour split reported: nothing added.
            json!({"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 7}),
        ] {
            session.handle_frame(json!({"type": "message_end", "message": {"role": "assistant", "content": [], "usage": usage}})).await;
        }
        let st = session.state.lock().await;
        assert_eq!((st.turn_usage.cache_write_tokens, st.turn_usage.cache_write_1h_tokens), (117, 50));
        assert_eq!(st.turn_cost, None, "no cost total stays unreported");
        drop(st);
        session.child.close().await;
    }

    #[tokio::test]
    async fn omp_content_boundaries_keep_progress_out_of_the_final_answer() {
        let (events, mut rx) = mpsc::channel(64);
        let session = omp_session(Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()), events, State::default());
        session.handle_frame(json!({"type":"message_start","message":{"role":"assistant"}})).await;
        for (index, text) in [(0, "Checking files."), (3, "Done.\n\nAll checks pass.")] {
            session
                .handle_frame(json!({"type":"message_update","assistantMessageEvent":{
                    "type":"text_delta","contentIndex":index,"delta":text
                }}))
                .await;
            session
                .handle_frame(json!({"type":"message_update","assistantMessageEvent":{
                    "type":"text_end","contentIndex":index,"content":text
                }}))
                .await;
        }
        session
            .handle_frame(json!({"type":"message_end","message":{"role":"assistant","content":[
                {"type":"text","text":"Checking files."},
                {"type":"thinking","thinking":"Private reasoning"},
                {"type":"toolCall","id":"tool-1","name":"read"},
                {"type":"text","text":"Done.\n\nAll checks pass."}
            ]}}))
            .await;
        let mut completions = Vec::new();
        while let Ok(event) = rx.try_recv() {
            if let DriverEvent::MessageCompleted { message_id, text, .. } = event {
                completions.push((message_id, text));
            }
        }
        assert!(completions.contains(&("m1:b0".into(), "Checking files.".into())));
        assert_eq!(completions.last(), Some(&("m1:b3".into(), "Done.\n\nAll checks pass.".into())));
        assert!(!completions.iter().any(|(_, text)| text.contains("Checking files.Done")));
        session.child.close().await;
    }

    #[tokio::test]
    async fn omp_refusal_blocks_stream_and_complete_as_text() {
        let (events, mut rx) = mpsc::channel(64);
        let session = omp_session(Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()), events, State::default());
        session.handle_frame(json!({"type":"message_start","message":{"role":"assistant"}})).await;
        session
            .handle_frame(json!({"type":"message_update","assistantMessageEvent":{
                "type":"refusal_delta","contentIndex":0,"delta":"I can't help. "
            }}))
            .await;
        session
            .handle_frame(json!({"type":"message_update","assistantMessageEvent":{
                "type":"refusal_end","contentIndex":0,"content":"I can't help. Try rephrasing."
            }}))
            .await;
        session
            .handle_frame(json!({"type":"message_end","message":{"role":"assistant","content":[
                {"type":"refusal","refusal":"I can't help. Try rephrasing."}
            ]}}))
            .await;
        let mut shape = Vec::new();
        while let Ok(event) = rx.try_recv() {
            match event {
                DriverEvent::TextDelta { delta, .. } => shape.push(format!("delta:{delta}")),
                DriverEvent::MessageCompleted { text, .. } => shape.push(format!("done:{text}")),
                _ => {}
            }
        }
        assert_eq!(shape, ["delta:I can't help. ", "done:I can't help. Try rephrasing.", "done:I can't help. Try rephrasing."]);
        session.child.close().await;
    }

    /// The `async-result` message OMP 18.4.10 sent over RPC for a bash job
    /// that hit its timeout.
    fn omp_timeout_delivery(job_id: &str) -> Value {
        json!({
            "role": "custom",
            "customType": "async-result",
            "content": format!("<system-notice>\nBackground job {job_id} has completed. Resume your work using the result below.\n[Command timed out after 20 seconds]\nerror: interrupted\nWall time: 20.24 seconds\n</system-notice>"),
            "display": true,
            "attribution": "agent",
            "details": {
                "meta": { "source": { "type": "report", "value": "background job delivery" } },
                "jobs": [{ "jobId": job_id, "type": "bash", "label": "sleep 30", "durationMs": 20236 }]
            }
        })
    }

    #[test]
    fn omp_async_result_reports_timeouts_and_exit_codes_as_failed() {
        assert_eq!(
            omp_async_result_outcomes(&omp_timeout_delivery("bg_2")),
            vec![OmpJobOutcome {
                job_id: "bg_2".into(),
                status: RuntimeTaskStatus::Failed,
                detail: Some("Command timed out after 20 seconds".into()),
                duration_ms: Some(20236),
            }]
        );

        let batch = json!({
            "type": "custom_message",
            "customType": "async-result",
            "content": "<system-notice>\n4 background jobs have completed. Resume your work using the results below.\n\n\
                ── Job bg_19 (cargo build 2>&1 | tail -5) ──\n    Finished `dev` profile\nCommand timed out after 5 seconds, retrying\nWall time: 217.39 seconds\n\
                ── Job bg_20 (cargo test\necho done) ──\nerror: test failed\nWall time: 3.10 seconds\n\nCommand exited with code 101\n\
                ── Job bg_21 (pnpm dev) ──\n[Command aborted]\n\
                ── Job bg_22 (make) ──\nok\n</system-notice>",
            "details": {
                "jobs": [
                    { "jobId": "bg_19", "type": "bash", "durationMs": 217390 },
                    { "jobId": "bg_20", "type": "bash", "durationMs": 3100 },
                    { "jobId": "bg_21", "type": "bash" },
                    { "jobId": "bg_22", "type": "bash", "status": "failed" }
                ]
            }
        });
        let outcomes: Vec<_> = omp_async_result_outcomes(&batch).into_iter().map(|outcome| (outcome.job_id, outcome.status)).collect();
        assert_eq!(
            outcomes,
            vec![
                ("bg_19".into(), RuntimeTaskStatus::Completed),
                ("bg_20".into(), RuntimeTaskStatus::Failed),
                ("bg_21".into(), RuntimeTaskStatus::Stopped),
                ("bg_22".into(), RuntimeTaskStatus::Failed),
            ]
        );
        assert_eq!(omp_runtime_status("timedOut"), RuntimeTaskStatus::Failed);
        assert_eq!(omp_runtime_status("started"), RuntimeTaskStatus::Running);
    }

    #[tokio::test]
    async fn omp_async_result_completes_an_auto_backgrounded_bash_task_once() {
        let (events, mut rx) = mpsc::channel(32);
        let session = omp_session(Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap()), events, State::default());
        let call = "call-4e35|fc_tmp_9iz";
        session
            .handle_frame(
                json!({ "type": "tool_execution_start", "toolCallId": call, "toolName": "bash", "args": { "command": "sleep 30" } }),
            )
            .await;
        session
            .handle_frame(json!({
                "type": "tool_execution_update", "toolCallId": call, "toolName": "bash",
                "args": { "command": "sleep 30" },
                "partialResult": { "content": [], "details": { "async": { "state": "running", "jobId": "bg_2", "type": "bash" } } }
            }))
            .await;
        // OMP's end frame has no `args`; the captured command must survive it.
        session
            .handle_frame(json!({
                "type": "tool_execution_end", "toolCallId": call, "toolName": "bash", "isError": false,
                "result": { "content": [], "details": { "async": { "state": "running", "jobId": "bg_2", "type": "bash" }, "timeoutSeconds": 20 } }
            }))
            .await;
        for _ in 0..2 {
            session.handle_frame(json!({ "type": "message_end", "message": omp_timeout_delivery("bg_2") })).await;
        }

        let mut started = Vec::new();
        let mut completed = Vec::new();
        while let Ok(event) = rx.try_recv() {
            match event {
                DriverEvent::RuntimeTaskStarted(task) => started.push(task),
                DriverEvent::RuntimeTaskCompleted(update) => completed.push(update),
                _ => {}
            }
        }
        assert_eq!(started.len(), 2);
        assert!(started.iter().all(|task| task.title == "sleep 30" && task.status == RuntimeTaskStatus::Running));
        assert_eq!(started[1].provider_thread_id.as_deref(), Some("bg_2"));
        assert_eq!(completed.len(), 1, "a repeated delivery must not complete the task twice");
        assert_eq!(completed[0].id, format!("tool:{call}"));
        assert_eq!(completed[0].status, Some(RuntimeTaskStatus::Failed));
        assert_eq!(completed[0].detail.as_deref(), Some("Command timed out after 20 seconds"));
        assert_eq!(completed[0].stats.as_ref().and_then(|stats| stats.duration_ms), Some(20236));
        assert!(session.state.lock().await.background_jobs.is_empty());
        session.child.kill().await;
    }

    #[tokio::test]
    async fn omp_turn_end_settles_jobs_omp_no_longer_runs() {
        let command = crate::test_process::omp();
        let (events, mut rx) = mpsc::channel(32);
        let mut state = State { active: true, ..State::default() };
        state.background_jobs.insert("bg_7".into(), "tool:call-7".into());
        state.background_jobs.insert("bg_8".into(), "tool:call-8".into());
        let session = omp_session(Arc::new(NdjsonChild::spawn(command).expect("spawn fake omp")), events, state);
        let reader = session.clone();
        tokio::spawn(async move { reader.read_loop().await });

        let mut completed = tokio::time::timeout(Duration::from_secs(3), async {
            let mut completed = Vec::new();
            while completed.len() < 2 {
                if let Some(DriverEvent::RuntimeTaskCompleted(update)) = rx.recv().await {
                    completed.push((update.id, update.status));
                }
            }
            completed
        })
        .await
        .expect("turn end should settle the jobs OMP no longer runs");
        completed.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            completed,
            vec![("tool:call-7".into(), Some(RuntimeTaskStatus::Failed)), ("tool:call-8".into(), Some(RuntimeTaskStatus::Stopped))]
        );
        session.child.kill().await;
    }

    #[test]
    fn pi_and_omp_use_their_native_skill_command_prefix() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "Use ".into() },
                ContentPart::Skill { name: "review".into(), path: "/skills/review/SKILL.md".into() },
                ContentPart::Text { text: " now".into() },
            ],
        };
        assert_eq!(prompt_text(&message), "/skill:review Use  now");
    }

    #[tokio::test]
    async fn omp_terminal_frame_completes_while_anchor_response_is_read() {
        let command = crate::test_process::omp();
        let child = Arc::new(NdjsonChild::spawn(command).expect("spawn fake omp"));
        let (events, mut rx) = mpsc::channel(8);
        let session = Arc::new(PiSession {
            flavor: Flavor::Omp,
            child,
            events,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(State { active: true, ..State::default() }),
            ready: Mutex::new(None),
            initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
            command_gate: Mutex::new(()),
            extension: None,
            _compaction_overlay: None,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names: extension::DEFAULT_APP_TOOL_NAMES.iter().map(|name| (*name).to_string()).collect(),
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        });
        let reader = session.clone();
        tokio::spawn(async move { reader.read_loop().await });

        let completed = tokio::time::timeout(Duration::from_secs(1), async {
            while let Some(event) = rx.recv().await {
                if let DriverEvent::TurnCompleted { anchors, .. } = event {
                    return anchors.turn_id;
                }
            }
            None
        })
        .await
        .expect("OMP terminal frame should not block its own response reader");

        assert_eq!(completed.as_deref(), Some("entry-1"));
        session.child.kill().await;
    }

    pub(crate) async fn verify_deny_and_cancel(flavor: Flavor) {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(16);
        let session = Arc::new(PiSession {
            flavor,
            child: child.clone(),
            events,
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            state: Mutex::new(State { active: true, ..Default::default() }),
            ready: Mutex::new(None),
            initialized: tokio::sync::watch::channel(Some(Ok(()))).1,
            command_gate: Mutex::new(()),
            extension: Some(extension::StagedExtension::new(PermissionMode::Supervised).unwrap()),
            _compaction_overlay: None,
            pending_app_tools: Mutex::new(HashMap::new()),
            app_tool_names: HashSet::new(),
            compaction_ended: tokio::sync::Notify::new(),
            prompt_hold: tokio::sync::watch::channel(HoldState::default()).0,
            hold_owners: std::sync::atomic::AtomicU64::new(0),
        });
        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));

        // Dispatch a real extension_ui_request into handle_ui_request and verify Deny writes wire JSONL response.
        let payload = json!({
            "version": 1,
            "requestId": "perm-deny-1",
            "toolCallId": "tool-deny-1",
            "toolName": "Bash",
            "input": { "command": "rm -rf /tmp/x" }
        });
        let title = format!(
            "{}{}",
            extension::PERMISSION_TITLE_PREFIX,
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string())
        );
        session.handle_ui_request(&json!({"type":"extension_ui_request","id":"perm-deny-1","method":"select","title":title})).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) =
            tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv()).await.unwrap()
        else {
            panic!("permission request event missing");
        };
        assert_eq!(request_id, "perm-deny-1");
        handle.respond_permission(&request_id, &ApprovalDecision::Deny { reason: Some("policy".into()) }).await.unwrap();
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() })
            .await
            .unwrap();
        assert_eq!(frame, json!({"type":"extension_ui_response","id":"perm-deny-1","value":extension::DENY}));

        // Dispatch a second pending approval and verify interrupt() withdraws pending approvals + close() fails closed.
        let title2 = format!(
            "{}{}",
            extension::PERMISSION_TITLE_PREFIX,
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                json!({"version":1,"requestId":"perm-cancel-2","toolCallId":"tool-cancel-2","toolName":"Bash","input":{"command":"ls"}})
                    .to_string()
            )
        );
        session.handle_ui_request(&json!({"type":"extension_ui_request","id":"perm-cancel-2","method":"select","title":title2})).await;
        assert!(matches!(
            tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv()).await.unwrap(),
            Some(DriverEvent::PermissionRequest { request_id, .. }) if request_id == "perm-cancel-2"
        ));
        handle.interrupt().await.unwrap();
        assert!(session.pending_approvals.lock().await.is_empty());
        assert!(matches!(
            tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv()).await.unwrap(),
            Some(DriverEvent::PermissionWithdrawn { request_id, cause: None }) if request_id == "perm-cancel-2"
        ));
        handle.close().await.unwrap();
        assert!(handle.set_permission_mode(PermissionMode::Supervised).await.is_err());
        assert!(handle.respond_permission("perm-cancel-2", &ApprovalDecision::AllowOnce).await.is_err());
    }
}

#[cfg(test)]
mod orchestration_part_tests {
    use super::*;
    use crate::test_support::*;

    #[test]
    fn thread_messages_and_agent_results_flatten_into_the_prompt() {
        assert_flattened(&prompt_text(&orchestration_message()));
    }
}
