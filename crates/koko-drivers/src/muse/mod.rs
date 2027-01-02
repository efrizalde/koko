//! Meta's Muse Code, driven over the Muse Session Protocol: JSON-RPC lines on the stdio of `muse serve`, the
//! interface Meta documents as stable and versioned.
//!
//! Seen from a real `muse` 1.5.5 answering to a local model endpoint:
//! - The client mints every command id (a UUIDv7), and a turn's id is the id of the `turn/start` that began it.
//! - `session/start` and `session/resume` take developer instructions and MCP servers for this session alone.
//! - A permission profile can be picked again on a loaded session (`session/resume` with `permissionProfile`).
//!   The OS sandbox is a flag of the process, so entering or leaving Full access takes a new one.
//! - No profile asks before `write_file` or `edit_file` inside the workspace (Meta's docs say the same), so
//!   Muse runs in Approve edits, Approve for me and Full access, and Koko refuses Ask for approval.
//! - `session/fork` copies a session through a completed turn, loaded or not.
//! - `view/subscribe` follows a subagent's own session.
//!
//! Notes marked "(recorded)" come from recorded protocol frames, not from that binary.

pub mod account;
mod items;
mod state;
#[cfg(test)]
pub(crate) mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use koko_protocol::process::apply_spawn_env;
use koko_protocol::rpc::{Problem, ProblemKind};
use koko_protocol::*;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use crate::catastrophic::DeleteScope;
use crate::ndjson::{NdjsonChild, SessionLifetime};
use crate::{AgentDriver, AgentSession, DriverError, DriverEvent, NativeToolBridge, ProbeContext, Result, SessionConfig, SpawnedSession};
pub use state::TASK_PREFIX;
use state::{Action, State};

/// The oldest release whose protocol frames were checked (recorded protocol frames).
const MIN_VERSION: (u64, u64, u64) = (1, 4, 3);
/// Koko updates Muse when asked; a launcher that updates on its own would do it under a running session.
pub const DISABLE_AUTOUPDATER: (&str, &str) = ("MUSE_NO_AUTO_UPDATE", "1");
/// The envelope version of the protocol this driver speaks.
const SCHEMA_VERSION: u64 = 1;
const START_TIMEOUT: Duration = Duration::from_secs(45);
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const CATALOG_TIMEOUT: Duration = Duration::from_secs(20);
const ONE_SHOT_TIMEOUT: Duration = Duration::from_secs(90);
/// How long a forked session may take to be let go of.
const LEAVE_TIMEOUT: Duration = Duration::from_secs(10);
/// The most pages read to fill one delivery gap.
const MAX_GAP_PAGES: usize = 50;

/// The program to run for `bin`. On Windows the installed `muse.cmd` starts PowerShell, which starts Muse,
/// several seconds later; the launcher's own `.muse-version` file names the program beside it.
fn program(bin: &Path) -> PathBuf {
    let launcher = bin.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("cmd"));
    let installed = || {
        let dir = bin.parent().filter(|_| launcher)?;
        let version = std::fs::read_to_string(dir.join(".muse-version")).ok()?;
        let version = version.trim();
        let plain = !version.is_empty() && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'));
        plain.then(|| dir.join(format!("muse-bin-{version}.exe"))).filter(|path| path.is_file())
    };
    installed().unwrap_or_else(|| bin.to_path_buf())
}

/// The key Muse uses instead of its login, and bills.
const API_KEY: &str = "META_API_KEY";

/// A `muse` command with an account's environment. A key the daemon happened to inherit is dropped, so only one set
/// in Koko is ever billed.
pub fn command<'a>(bin: &Path, env: impl IntoIterator<Item = (&'a String, &'a String)>) -> Command {
    let mut command = crate::binary::command(program(bin));
    command.env_remove(API_KEY);
    apply_spawn_env(&mut command, env);
    command.env(DISABLE_AUTOUPDATER.0, DISABLE_AUTOUPDATER.1);
    command
}

/// Why Muse can't run in a mode: it has no mode that asks before an edit.
fn mode_refusal(mode: PermissionMode) -> Option<DriverError> {
    (mode == PermissionMode::Supervised).then(|| {
        DriverError::problem(
            Problem::new(
                ProblemKind::InvalidInput,
                "Muse Code never asks before editing files in the workspace, so it can't run in Ask for approval.",
            )
            .with_subject("mode")
            .with_copy(
                "That permission mode isn't available",
                "Muse Code edits files without asking. Choose Approve edits to be asked before its commands, Approve for me, or Full access.",
            ),
        )
    })
}

/// What a mode is at Muse: its permission profile and its approval mode.
fn posture(mode: PermissionMode, plan: bool) -> (&'static str, &'static str) {
    match mode {
        // Plan writes nothing. Without a sandbox (Full access) a command still could, so commands ask.
        _ if plan => (":read-only", "promptUnmatched"),
        PermissionMode::FullAccess => (":unrestricted", "allowAll"),
        PermissionMode::Auto => (":auto-review", "promptUnmatched"),
        PermissionMode::AcceptEdits | PermissionMode::Supervised => (":ask-me", "promptUnmatched"),
    }
}

fn serve_args(mode: PermissionMode) -> Vec<&'static str> {
    let mut args = vec!["serve", "--trust-workspace"];
    if mode == PermissionMode::FullAccess {
        args.push("--disable-sandbox");
    }
    args
}

/// Arguments of a host that can change nothing.
const READ_ARGS: [&str; 3] = ["serve", "--disable-shell", "--disable-write"];
/// Keeps no record of its sessions. Such a host lists no models and refuses a permission profile.
const EPHEMERAL: &str = "--no-session-log";

fn initialize_params(capabilities: &[&str]) -> Value {
    json!({
        "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
        "capabilities": { "requestedCapabilities": capabilities },
    })
}

fn command_id() -> String {
    Uuid::now_v7().to_string()
}

/// `params` as a command: Muse runs one command id once, however often it arrives.
fn as_command(mut params: Value) -> Value {
    params["commandId"] = json!(command_id());
    params
}

type Reply = std::result::Result<Value, Value>;

/// The process and its request ids.
struct Host {
    child: Arc<NdjsonChild>,
    pending: Mutex<HashMap<i64, oneshot::Sender<Reply>>>,
    next_id: AtomicI64,
    closed: AtomicBool,
}

impl Host {
    fn new(command: Command) -> Result<Arc<Self>> {
        let child = Arc::new(NdjsonChild::spawn(command)?);
        Ok(Arc::new(Self { child, pending: Mutex::default(), next_id: AtomicI64::new(1), closed: AtomicBool::new(false) }))
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.call_within(method, params, CALL_TIMEOUT).await
    }

    async fn call_within(&self, method: &str, params: Value, limit: Duration) -> Result<Value> {
        self.ask(method, params, limit).await?.map_err(|error| refused(method, &error))
    }

    /// The host's own answer, a refusal included.
    async fn ask(&self, method: &str, params: Value, limit: Duration) -> Result<Reply> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = oneshot::channel();
        self.pending.lock().await.insert(id, reply);
        if self.closed.load(Ordering::SeqCst) {
            self.pending.lock().await.remove(&id);
            return Err(DriverError::ProcessExited("Muse Code is not running.".into()));
        }
        self.child.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await?;
        match tokio::time::timeout(limit, answer).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => Err(DriverError::ProcessExited("Muse Code exited while Koko waited for an answer.".into())),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(DriverError::Protocol(format!("Muse Code didn't answer {method} in time")))
            }
        }
    }

    /// One line from the process: an answer is delivered, anything else is returned for the caller.
    async fn take(&self, frame: Value) -> Option<Value> {
        match (frame.get("method").is_some(), frame["id"].as_i64()) {
            (false, Some(id)) => {
                if let Some(reply) = self.pending.lock().await.remove(&id) {
                    let answer = match frame.get("error") {
                        Some(error) => Err(error.clone()),
                        None => Ok(frame["result"].clone()),
                    };
                    // The caller may have stopped waiting; its answer is then nobody's.
                    let _unclaimed = reply.send(answer);
                }
                None
            }
            // `approval/request` and `userInput/request` only ask for a receipt: the same facts come as
            // notifications, and the decision is a command of its own.
            (true, Some(_)) => {
                if let Err(error) = self.child.write(&json!({ "jsonrpc": "2.0", "id": frame["id"], "result": {} })).await {
                    tracing::debug!(%error, "could not acknowledge a Muse request");
                }
                None
            }
            _ => Some(frame),
        }
    }

    async fn next(&self) -> Option<Value> {
        self.child.lines.lock().await.recv().await
    }

    async fn ended(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.pending.lock().await.clear();
    }

    /// The handshake. Refuses a protocol envelope this driver does not know.
    async fn initialize(&self, capabilities: &[&str], limit: Duration) -> Result<Value> {
        let answer = self.call_within("initialize", initialize_params(capabilities), limit).await?;
        if answer["schema"]["version"].as_u64() != Some(SCHEMA_VERSION) {
            return Err(DriverError::Protocol("This Muse Code speaks a protocol version Koko doesn't know. Update Koko.".into()));
        }
        self.child.write(&json!({ "jsonrpc": "2.0", "method": "initialized" })).await?;
        Ok(answer)
    }
}

/// Muse's refusal as an error: its own message, and the kind that says what happened.
fn refused(method: &str, error: &Value) -> DriverError {
    let said = error["message"].as_str().unwrap_or("no reason given");
    // `goal/pause command <id> rejected: <why>`: only the why says anything.
    let said = said.rsplit_once(" rejected: ").map_or(said, |(_, why)| why);
    match error["data"]["kind"].as_str() {
        Some("sessionNotFound") => {
            DriverError::Unsupported("Muse Code no longer has this conversation. Start a new chat, or continue it on another agent.".into())
        }
        Some("forkBoundaryInvalid") => DriverError::Unsupported("Muse Code can't go back to this point in the conversation.".into()),
        Some("commandRejected") if error["data"]["reason"] == "missing_goal" => {
            goal_problem("Muse Code has no goal to change", "Set one first: type /goal and what Muse should work toward.")
        }
        Some("commandRejected") => DriverError::Unsupported(format!("Muse Code refused {method}: {said}")),
        _ => DriverError::Protocol(format!("{method}: {said}")),
    }
}

fn goal_problem(title: &str, hint: &str) -> DriverError {
    DriverError::problem(Problem::new(ProblemKind::InvalidInput, title).with_subject("goal").with_copy(title, hint))
}

/// A short-lived host that reads and changes nothing.
pub(crate) struct ReadHost {
    host: Arc<Host>,
    notes: mpsc::UnboundedReceiver<Value>,
    _lifetime: SessionLifetime,
}

impl ReadHost {
    pub(crate) async fn start(bin: &Path, context: &ProbeContext, extra: &[&str], limit: Duration) -> Result<Self> {
        let mut command = command(bin, &context.env);
        command.args(READ_ARGS).args(extra);
        if let Some(cwd) = context.cwd.as_deref().filter(|cwd| cwd.is_dir()) {
            command.current_dir(cwd);
        }
        let host = Host::new(command)?;
        let mut lifetime = SessionLifetime::new(host.child.clone());
        let (notes_tx, notes) = mpsc::unbounded_channel();
        let reader = host.clone();
        lifetime.track(tokio::spawn(async move {
            while let Some(frame) = reader.next().await {
                if let Some(note) = reader.take(frame).await
                    && notes_tx.send(note).is_err()
                {
                    break;
                }
            }
            reader.ended().await;
        }));
        host.initialize(&[], limit).await?;
        Ok(Self { host, notes, _lifetime: lifetime })
    }

    pub(crate) async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.host.call(method, params).await
    }

    pub(crate) async fn close(self) {
        self.host.child.close().await;
    }

    /// One tool-free prompt in a session of its own, and the final answer.
    async fn ask(&mut self, cwd: &Path, prompt: &str, model: Option<&str>) -> Result<String> {
        let mut start = json!({ "workspaceRoot": plain_root(cwd), "approvalMode": "denyUnmatched" });
        if let Some(model) = model {
            start["modelId"] = json!(model);
        }
        let started = self.call("session/start", as_command(start)).await?;
        let session = started["session"]["sessionId"].clone();
        let turn = self
            .call("turn/start", as_command(json!({ "sessionId": session, "input": [{ "type": "text", "text": prompt }] })))
            .await?["turnId"]
            .clone();
        let mut said = String::new();
        while let Some(note) = self.notes.recv().await {
            let params = &note["params"];
            if params["sessionId"] != session {
                continue;
            }
            match note["method"].as_str() {
                Some("item/completed") if params["item"]["kind"] == "agentMessage" && params["item"]["turnId"] == turn => {
                    said = params["item"]["text"].as_str().unwrap_or_default().to_owned();
                }
                // The answer is complete here; the turn itself stays open for Muse's own reminders.
                Some("turn/foregroundCompleted") if params["turnId"] == turn && !said.trim().is_empty() => return Ok(said),
                Some("turn/completed") if params["turnId"] == turn => {
                    if params["terminal"] == "completed" && !said.trim().is_empty() {
                        return Ok(said);
                    }
                    let why = params["error"]["message"].as_str().or_else(|| params["reason"].as_str()).unwrap_or("it gave no answer");
                    return Err(DriverError::Protocol(format!("Muse Code's prompt failed: {why}")));
                }
                _ => {}
            }
        }
        Err(DriverError::ProcessExited("Muse Code exited before it answered.".into()))
    }
}

/// A finished tool item of a saved session as Koko records it: name, input, output, and whether it failed.
pub(crate) fn history_items(item: &Value) -> Option<(String, Value, Value, bool)> {
    let tool = item["tool"].as_str().unwrap_or("bash");
    if items::HIDDEN_TOOLS.contains(&tool) {
        return None;
    }
    let shell = items::is_shell(tool);
    let args = match item["commandText"].as_str() {
        Some(command) => json!({ "command": command }),
        None => items::arguments(item["args"].as_str()),
    };
    let (name, input) = items::tool_call(tool, args);
    Some((name, input, items::tool_output(shell, item), items::is_error(item)))
}

/// A folder as `session/start` takes it: resolved, without Windows' `\\?\` prefix.
pub(crate) fn plain_root(path: &Path) -> String {
    plain(&std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()).to_string_lossy())
}

/// A folder without the `\\?\` prefix of its canonical form.
pub(crate) fn plain(folder: &str) -> String {
    match folder.strip_prefix(r"\\?\") {
        Some(rest) => rest.strip_prefix(r"UNC\").map_or_else(|| rest.to_owned(), |share| format!(r"\\{share}")),
        None => folder.to_owned(),
    }
}

/// Where a session's commands run, for the deletes Koko always asks about.
fn delete_scope(cwd: &Path) -> DeleteScope {
    let cwd = plain(&cwd.to_string_lossy());
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).ok().filter(|home| !home.is_empty());
    DeleteScope { workspace: Some(cwd.clone()), cwd, home }
}

/// A folder as `turn/start` takes it: the canonical form, which on Windows keeps its `\\?\` prefix.
fn canonical_root(path: &Path) -> String {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()).to_string_lossy().into_owned()
}

/// Koko's instructions and tools for this session. The server is optional to Muse: without it a turn still runs.
fn session_config(bridge: Option<&NativeToolBridge>, tools: bool) -> Option<Value> {
    let bridge = bridge?;
    let mut config = json!({});
    if let Some(instructions) = bridge.provider_instructions() {
        config["developerPrompt"] = json!(instructions);
    }
    if tools && let (Some(url), Some(authorization)) = (&bridge.endpoint, &bridge.authorization) {
        config["mcpServers"][&bridge.server_name] = json!({
            "transport": "streamableHttp",
            "mode": "optional",
            "url": url,
            "headers": { "Authorization": format!("Bearer {authorization}") },
        });
    }
    Some(config)
}

pub struct MuseDriver;

impl MuseDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let kind = self.kind();
        let mut status = ProviderStatus {
            kind,
            display_name: kind.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.into_iter().filter(|mode| mode_refusal(*mode).is_none()).collect(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: Vec::new(),
            models: Vec::new(),
            instances: vec!["default".into()],
        };
        let bin = match crate::binary::resolve(kind, context.binary.as_ref()) {
            Ok(bin) => bin,
            Err(error) => {
                status.unavailable_reason = Some(format!("{error}. {}", install_hint()));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        let Some(version) = crate::binary::version_of(&program(&bin), &["--version"]).await else {
            status.unavailable_reason = Some("could not run `muse --version`".into());
            return status;
        };
        status.available = crate::binary::at_least(&version, MIN_VERSION);
        status.version = Some(version.clone());
        if !status.available {
            let (major, minor, patch) = MIN_VERSION;
            status.unavailable_reason = Some(format!("{version} is older than the required {major}.{minor}.{patch}"));
            return status;
        }
        // The program works either way, so a missing list never makes Muse unavailable.
        match account::catalog(&bin, context, CATALOG_TIMEOUT).await {
            Ok(models) if models.is_empty() => {
                status.unavailable_reason = Some("Muse Code listed no models. Sign in with `muse login`, then refresh models.".into());
            }
            Ok(models) => status.models = models,
            Err(error) => {
                tracing::debug!(%error, "muse did not list its models");
                status.unavailable_reason =
                    Some("Muse Code's models could not be listed. Check you are signed in, then refresh models.".into());
            }
        }
        for effort in status.models.iter().flat_map(|model| &model.efforts) {
            if !status.supported_efforts.contains(effort) {
                status.supported_efforts.push(effort.clone());
            }
        }
        status
    }
}

/// Meta's own install command for this computer.
pub fn install_hint() -> &'static str {
    if cfg!(windows) {
        "Install with: irm https://dev.meta.ai/install.ps1 | iex"
    } else {
        "Install with: curl -fsSL https://dev.meta.ai/install.sh | bash"
    }
}

#[async_trait]
impl AgentDriver for MuseDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Muse
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_inner(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_inner(context).await
    }

    fn permission_mode_refusal(&self, mode: PermissionMode) -> Option<DriverError> {
        mode_refusal(mode)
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

    async fn one_shot(
        &self,
        cwd: &Path,
        prompt: &str,
        binary: Option<&PathBuf>,
        env: &std::collections::BTreeMap<String, String>,
    ) -> Result<String> {
        self.one_shot_model(cwd, prompt, binary, env, None).await
    }

    async fn one_shot_model(
        &self,
        cwd: &Path,
        prompt: &str,
        binary: Option<&PathBuf>,
        env: &std::collections::BTreeMap<String, String>,
        model: Option<&str>,
    ) -> Result<String> {
        let bin = crate::binary::resolve(self.kind(), binary)?;
        let context = ProbeContext { binary: binary.cloned(), cwd: Some(cwd.to_path_buf()), env: env.clone() };
        let run = async {
            let mut host = ReadHost::start(&bin, &context, &[EPHEMERAL], START_TIMEOUT).await?;
            let answer = host.ask(cwd, prompt, model).await;
            host.close().await;
            answer
        };
        tokio::time::timeout(ONE_SHOT_TIMEOUT, run)
            .await
            .unwrap_or_else(|_| Err(DriverError::Protocol("Muse Code's prompt took too long.".into())))
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        if let Some(refusal) = mode_refusal(config.permission_mode) {
            return Err(refusal);
        }
        let bridge = config.native_tool_bridge.clone();
        if let Some(bridge) = &bridge {
            bridge.validate()?;
            if bridge.restrictions.require_enforcement {
                return Err(DriverError::Unsupported("Muse Code can't be held to a coordinator's tool restrictions.".into()));
            }
        }
        let bin = crate::binary::resolve(self.kind(), config.binary.as_ref())?;
        let mut command = command(&bin, &config.env);
        command.args(serve_args(config.permission_mode)).current_dir(&config.cwd);
        tracing::info!(bin = %bin.display(), cwd = %config.cwd.display(), "spawning muse serve");
        let host = Host::new(command)?;
        let mut lifetime = SessionLifetime::new(host.child.clone());
        let (events, receiver) = mpsc::channel(1024);
        let server = bridge.as_ref().map(|bridge| bridge.server_name.clone());
        let session = Arc::new(Session {
            host,
            events,
            state: Mutex::new(State::new(config.permission_mode, server, delete_scope(&config.cwd))),
            wanted: Mutex::new(Wanted {
                mode: config.permission_mode,
                plan: false,
                model: config.model.clone(),
                effort: config.effort.clone(),
                applied_model: None,
                applied: Some(posture(config.permission_mode, false)),
            }),
            skills: Mutex::default(),
            carried: Mutex::default(),
            root: canonical_root(&config.cwd),
        });
        let reader = session.clone();
        lifetime.track(tokio::spawn(async move { reader.read().await }));

        let hello = session.host.initialize(&["sessionMcp"], START_TIMEOUT).await?;
        let tools = hello["grantedCapabilities"].as_array().is_some_and(|granted| granted.contains(&json!("sessionMcp")));
        let opened = session.open(&config, session_config(bridge.as_ref(), tools)).await.inspect_err(|error| {
            // A fork that fails here goes on from a copied transcript, and the thread doesn't say why.
            tracing::warn!(%error, fork = config.fork, "could not open the Muse session");
        })?;
        session.bind(&opened).await?;
        if bridge.as_ref().is_some_and(|bridge| bridge.endpoint.is_some()) && !tools {
            session.warn("This Muse Code can't use Koko's tools. Update it to get them.").await;
        }
        if config.permission_mode != PermissionMode::FullAccess
            && let Some(warning) = sandbox_warning(&hello)
        {
            session.warn(&warning).await;
        }
        let after = session.clone();
        lifetime.track(tokio::spawn(async move { after.read_extras().await }));
        Ok(SpawnedSession { session: Box::new(Handle(session, lifetime)), events: receiver })
    }
}

/// Muse refuses every command when it can't sandbox them, so say so before the first one fails.
fn sandbox_warning(hello: &Value) -> Option<String> {
    if hello["sandboxAvailability"] != "unavailable" {
        return None;
    }
    Some(if hello["platformOs"] == "windows" && hello["sandboxUnavailableReason"] == "setupRequired" {
        "Muse Code's commands will fail until its Windows sandbox is set up. Run `muse sandbox windows setup` in a terminal, or use Full access.".into()
    } else {
        "Muse Code can't sandbox commands on this computer, so they will fail. Use Full access to run them without a sandbox.".into()
    })
}

/// What the person picked, and what Muse was last told.
struct Wanted {
    mode: PermissionMode,
    plan: bool,
    model: Option<String>,
    effort: Option<String>,
    applied_model: Option<String>,
    /// The posture Muse has. `None` when it refused part of a change, so the next one sends all of it.
    applied: Option<(&'static str, &'static str)>,
}

struct Session {
    host: Arc<Host>,
    events: mpsc::Sender<DriverEvent>,
    state: Mutex<State>,
    wanted: Mutex<Wanted>,
    /// The skills Muse lists, each a `/name` it can run.
    skills: Mutex<Vec<String>>,
    /// What Koko tells a session once and put ahead of a `/goal`, which has no place for it. The next message takes it
    /// along.
    carried: Mutex<Vec<ContentPart>>,
    root: String,
}

struct Handle(Arc<Session>, #[allow(dead_code, reason = "dropping it ends the process and its tasks")] SessionLifetime);

impl Session {
    async fn emit(&self, event: DriverEvent) {
        if self.events.send(event).await.is_err() {
            tracing::debug!("a Muse event arrived after its thread let go of the session");
        }
    }

    async fn warn(&self, text: &str) {
        self.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text: text.into(), data: None }).await;
    }

    async fn id(&self) -> String {
        self.state.lock().await.session.clone()
    }

    async fn command(&self, method: &str, params: Value) -> Result<Value> {
        self.host.call(method, as_command(params)).await
    }

    /// Start, resume or fork the native session.
    async fn open(&self, config: &SessionConfig, extras: Option<Value>) -> Result<Value> {
        let (profile, approvals) = posture(config.permission_mode, false);
        let with_extras = |mut params: Value| {
            if let Some(extras) = &extras {
                params["config"] = extras.clone();
            }
            params
        };
        let resumed = match (&config.resume_session_id, config.fork) {
            (Some(id), false) => Some(id.clone()),
            (Some(id), true) => match &config.rewind {
                // Everything is dropped: that is a new conversation.
                Some(rewind) if rewind.keep_through.is_none() => None,
                rewind => {
                    let mut params = json!({ "sessionId": id, "excludeItems": true });
                    if let Some(rewind) = rewind {
                        let kept = rewind.keep_through.as_ref().and_then(|kept| kept.turn_id.clone());
                        let kept = kept.ok_or_else(|| {
                            DriverError::Unsupported(
                                "Koko has no record of where this turn ends in Muse Code, so it can't go back to it.".into(),
                            )
                        })?;
                        params["cutPoint"] = json!({ "lastTurnId": kept });
                    }
                    let forked = self.command("session/fork", params).await?;
                    let forked = items::text(&forked["session"]["sessionId"]).ok_or_else(|| no_session("session/fork"))?;
                    // The fork is loaded without Koko's tools, which a loaded session can't gain: let go of it
                    // first, and the resume below loads it with them.
                    self.command("session/leave", json!({ "sessionId": forked })).await?;
                    Some(forked)
                }
            },
            (None, _) => None,
        };
        let Some(id) = resumed else {
            let mut params = json!({
                "workspaceRoot": plain_root(&config.cwd),
                "approvalMode": approvals,
                "permissionProfile": profile,
            });
            if let Some(model) = &config.model {
                params["modelId"] = json!(model);
                params["providerId"] = json!("meta");
            }
            let opened = self.command("session/start", with_extras(params)).await?;
            self.state.lock().await.fresh = true;
            return Ok(opened);
        };
        let params = with_extras(json!({ "sessionId": id, "excludeItems": true, "permissionProfile": profile }));
        let opened = self.resume(params).await?;
        // A resumed session keeps the approval mode it had; this one's is what the thread says now.
        self.command("session/setApprovalMode", json!({ "sessionId": id, "mode": approvals })).await?;
        Ok(opened)
    }

    /// `session/resume`, again while Muse says the session is still being let go of.
    async fn resume(&self, params: Value) -> Result<Value> {
        let until = tokio::time::Instant::now() + LEAVE_TIMEOUT;
        loop {
            match self.host.ask("session/resume", as_command(params.clone()), CALL_TIMEOUT).await? {
                Ok(opened) => return Ok(opened),
                Err(error) if error["data"]["retryable"] == true && tokio::time::Instant::now() < until => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(error) => return Err(refused("session/resume", &error)),
            }
        }
    }

    async fn bind(&self, opened: &Value) -> Result<()> {
        let session = &opened["session"];
        let id = items::text(&session["sessionId"]).ok_or_else(|| no_session("Muse Code"))?;
        let model = items::text(&session["modelId"]);
        self.state.lock().await.session = id.clone();
        self.wanted.lock().await.applied_model = model.clone();
        self.emit(DriverEvent::SessionBound { session_id: id, model }).await;
        Ok(())
    }

    /// What the composer and the limits view want and no turn waits for: the skills and the last known usage.
    async fn read_extras(&self) {
        let session = self.id().await;
        match self.host.call("skill/list", json!({ "sessionId": session })).await {
            Ok(listed) => {
                let commands = commands(&listed["skills"]);
                *self.skills.lock().await = commands.iter().filter(|command| command.name != "goal").map(|c| c.name.clone()).collect();
                self.emit(DriverEvent::CommandsUpdated(commands)).await;
            }
            Err(error) => tracing::debug!(%error, "muse did not list its skills"),
        }
        if let Ok(read) = self.host.call("usage/read", json!({})).await
            && let Some(limits) = account::usage_limits(&read["usage"])
        {
            self.emit(DriverEvent::UsageUpdated(ProviderUsage { context: None, limits: Some(limits), prompt_cache: None })).await;
        }
    }

    async fn read(self: Arc<Self>) {
        while let Some(frame) = self.host.next().await {
            let Some(note) = self.host.take(frame).await else { continue };
            let Some(method) = note["method"].as_str() else { continue };
            let actions = self.state.lock().await.on(method, &note["params"]);
            self.act(actions).await;
        }
        let code = self.host.child.wait().await;
        self.host.ended().await;
        let stderr = self.host.child.stderr_tail().await;
        let error = match code {
            Some(0) | None => None,
            Some(code) if stderr.is_empty() => Some(format!("exit code {code}")),
            Some(_) => Some(stderr),
        };
        self.emit(DriverEvent::Exited { code, error }).await;
    }

    async fn act(self: &Arc<Self>, actions: Vec<Action>) {
        for action in actions {
            match action {
                Action::Emit(event) => self.emit(event).await,
                // The answers come through the loop that is running this, so none is awaited here.
                Action::Command(method, params) => self.send(method, as_command(params)),
                Action::Follow(child) => self.send("view/subscribe", json!({ "sessionId": child })),
                Action::Fill { session, after, next } => self.fill_later(session, after, next),
            }
        }
    }

    fn send(self: &Arc<Self>, method: &'static str, params: Value) {
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.host.call(method, params).await {
                tracing::warn!(%error, method, "muse refused a command");
            }
        });
    }

    fn fill_later(self: &Arc<Self>, session: String, after: String, next: String) {
        let this = self.clone();
        let filled: std::pin::Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(async move { this.fill(&session, after, &next).await });
        tokio::spawn(filled);
    }

    /// Read the events a delivery gap skipped. Items carry revisions, so one already seen changes nothing.
    async fn fill(self: Arc<Self>, session: &str, mut cursor: String, next: &str) {
        for _ in 0..MAX_GAP_PAGES {
            let page = match self.host.call("view/page", json!({ "sessionId": session, "cursor": cursor, "limit": 500 })).await {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(%error, "could not read the Muse events a gap skipped");
                    return self.warn("Some of Muse Code's activity could not be shown.").await;
                }
            };
            for event in page["events"].as_array().into_iter().flatten() {
                if event["params"]["viewCursor"] == next {
                    return;
                }
                if let Some(method) = event["method"].as_str() {
                    let actions = self.state.lock().await.on(method, &event["params"]);
                    self.act(actions).await;
                }
            }
            match page["nextCursor"].as_str() {
                Some(next) => cursor = next.to_owned(),
                None => return,
            }
        }
        tracing::warn!("a Muse delivery gap was too long to read");
        self.warn("Some of Muse Code's activity could not be shown.").await;
    }

    /// Tell Muse the profile the mode calls for, when it changed.
    async fn apply_posture(&self) -> Result<()> {
        let (mode, plan, applied) = {
            let wanted = self.wanted.lock().await;
            (wanted.mode, wanted.plan, wanted.applied)
        };
        let next = posture(mode, plan);
        if applied != Some(next) {
            self.wanted.lock().await.applied = None;
            let session = self.id().await;
            // The approval mode first: commands must already ask when the profile changes under them.
            self.command("session/setApprovalMode", json!({ "sessionId": session, "mode": next.1 })).await?;
            self.command("session/resume", json!({ "sessionId": session, "excludeItems": true, "permissionProfile": next.0 })).await?;
            self.wanted.lock().await.applied = Some(next);
        }
        self.state.lock().await.set_posture(mode, plan);
        Ok(())
    }

    async fn apply_model(&self) -> Result<()> {
        let model = {
            let wanted = self.wanted.lock().await;
            wanted.model.clone().filter(|model| wanted.applied_model.as_ref() != Some(model))
        };
        if let Some(model) = model {
            let session = self.id().await;
            self.command("session/setModel", json!({ "sessionId": session, "model": { "modelId": model, "providerId": "meta" } })).await?;
            self.wanted.lock().await.applied_model = Some(model);
        }
        Ok(())
    }

    /// `/goal`, Muse's own command, which its protocol has as methods rather than as input.
    /// `alone`: nothing of Koko's comes with the message, which a goal has no place for.
    async fn goal(&self, message_id: &str, arguments: &str, alone: bool) -> Result<()> {
        let session = self.id().await;
        let (word, rest) = arguments.split_once(char::is_whitespace).unwrap_or((arguments, ""));
        let (method, params, said) = match (word, rest.trim()) {
            ("", _) => return Err(goal_problem("Say what the goal is", "Type it after /goal and send again.")),
            ("pause", "") => ("goal/pause", json!({ "sessionId": session }), "Goal paused".to_owned()),
            ("clear", "") => ("goal/clear", json!({ "sessionId": session }), "Goal cleared".to_owned()),
            ("resume", "") => ("goal/resume", json!({ "sessionId": session }), "Goal resumed".to_owned()),
            ("edit", objective) if !objective.is_empty() => {
                ("goal/edit", json!({ "sessionId": session, "objective": objective }), format!("Goal set: {objective}"))
            }
            _ => ("goal/set", json!({ "sessionId": session, "objective": arguments }), format!("Goal set: {arguments}")),
        };
        if !alone && matches!(method, "goal/set" | "goal/edit") {
            return Err(goal_problem(
                "Muse Code can't set a goal with this message",
                "Other text goes ahead of it, which a goal can't carry. Leave Plan or Debug mode, pause this chat's Koko goal, or send another message first.",
            ));
        }
        let accepted = self.command(method, params).await?;
        let message =
            DriverEvent::MessageCompleted { message_id: message_id.into(), origin: EventOrigin::Root, text: said, thinking: None };
        self.emit(message).await;
        // Setting or resuming a goal starts Muse on it: the turn it names is this message's turn.
        if let Some(turn) = accepted["turnId"].as_str().filter(|_| matches!(method, "goal/set" | "goal/resume" | "goal/edit")) {
            let mut state = self.state.lock().await;
            if state.turn.as_ref().is_none_or(|running| running.id != turn) && !state.ended(turn) {
                state.begin(turn.to_owned());
            }
            return Ok(());
        }
        self.emit(DriverEvent::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 0,
            anchors: Default::default(),
            partial: false,
        })
        .await;
        Ok(())
    }
}

fn no_session(from: &str) -> DriverError {
    DriverError::Protocol(format!("{from} answered without a session id"))
}

/// Muse's skills as composer commands, with `/goal`. `/compact` is Koko's own action.
fn commands(skills: &Value) -> Vec<ProviderCommand> {
    let mut listed = vec![ProviderCommand {
        name: "goal".into(),
        description: "Set a goal Muse keeps working toward".into(),
        aliases: Vec::new(),
        source: None,
        input_hint: Some("<objective> | pause | resume | clear".into()),
        subcommands: Vec::new(),
    }];
    for skill in skills.as_array().into_iter().flatten() {
        let Some(name) = items::text(&skill["selector"]).filter(|name| !name.contains(char::is_whitespace)) else { continue };
        if listed.iter().any(|command| command.name == name) {
            continue;
        }
        listed.push(ProviderCommand {
            name,
            description: items::text(&skill["description"]).unwrap_or_else(|| "Run this skill".into()),
            aliases: skill["aliases"].as_array().into_iter().flatten().filter_map(items::text).collect(),
            source: items::text(&skill["source"]),
            input_hint: items::text(&skill["argumentHint"]),
            subcommands: Vec::new(),
        });
    }
    listed
}

#[async_trait]
impl AgentSession for Handle {
    fn pid(&self) -> Option<u32> {
        self.0.host.child.pid()
    }

    async fn send_message(&self, message_id: &str, message: &UserMessage) -> Result<()> {
        let session = &self.0;
        // Fails closed: a Plan turn never starts in a profile that can write.
        session.apply_posture().await?;
        session.apply_model().await?;
        if let Some(at) = items::command_part(message) {
            let prose = message.parts[at..].iter().filter_map(|part| match part {
                ContentPart::Text { text } => Some(text.as_str()),
                _ => None,
            });
            if let Some(("goal", arguments)) = items::split_command(&prose.collect::<String>()) {
                let alone = at == 0 && session.carried.lock().await.is_empty();
                session.goal(message_id, arguments, alone).await?;
                session.carried.lock().await.extend(message.parts[..at].iter().filter(|part| !items::of_one_turn(part)).cloned());
                return Ok(());
            }
        }
        let mut whole = UserMessage { parts: session.carried.lock().await.clone() };
        if !whole.parts.is_empty() {
            whole.parts.push(ContentPart::Text { text: "\n\n".into() });
        }
        whole.parts.extend_from_slice(&message.parts);
        let input = items::input_parts(&whole, &session.skills.lock().await);
        if input.is_empty() {
            return Err(DriverError::Unsupported("Muse Code needs text or an image.".into()));
        }
        let id = command_id();
        let native = session.id().await;
        let mut params = json!({
            "commandId": id,
            "sessionId": native,
            "input": input,
            "ifBusy": "queue",
            // A resumed session remembers its old folder; this thread's may have moved (recorded).
            "workspaceRoots": [session.root],
        });
        if let Some(effort) = &session.wanted.lock().await.effort {
            params["reasoningEffort"] = json!(effort);
        }
        // The turn is known before Muse can say anything about it.
        session.state.lock().await.begin(id.clone());
        if let Err(error) = session.host.call("turn/start", params).await {
            session.state.lock().await.abandon(&id);
            // Written, then no acknowledgement: the turn may already be
            // running. A definite refusal Muse answers with stays as is.
            return Err(match error {
                DriverError::ProcessExited(_) | DriverError::Io(_) => {
                    DriverError::OutcomeUnknown("turn/start was sent but Muse Code exited before answering".into())
                }
                DriverError::Protocol(text) if text.contains("didn't answer turn/start in time") => {
                    DriverError::OutcomeUnknown("turn/start was sent but Muse Code did not answer in time".into())
                }
                other => other,
            });
        }
        session.carried.lock().await.clear();
        Ok(())
    }

    async fn steer(&self, _message_id: &str, message: &UserMessage) -> Result<()> {
        let session = &self.0;
        let (native, turn) = {
            let state = session.state.lock().await;
            (state.session.clone(), state.turn.as_ref().map(|turn| turn.id.clone()).ok_or(DriverError::SteerFallback)?)
        };
        let input = items::input_parts(message, &session.skills.lock().await);
        match session.command("turn/steer", json!({ "sessionId": native, "expectedTurnId": turn, "input": input })).await {
            Ok(_) => Ok(()),
            // The turn ended first, or takes no input now: the message goes as the next turn instead.
            Err(DriverError::Unsupported(_)) => Err(DriverError::SteerFallback),
            Err(error) => Err(error),
        }
    }

    async fn compact(&self) -> Result<()> {
        let session = &self.0;
        let native = {
            let mut state = session.state.lock().await;
            if state.turn.is_some() {
                return Err(DriverError::Unsupported("Wait for Muse Code to finish before compacting.".into()));
            }
            state.compacting = true;
            state.session.clone()
        };
        let answer = session.command("session/compact", json!({ "sessionId": native })).await;
        let refusal = match answer {
            Ok(answer) if answer["status"] != "noop" => return Ok(()),
            Ok(answer) => items::text(&answer["reason"]),
            Err(DriverError::Unsupported(_)) => None,
            Err(error) => {
                session.state.lock().await.compacting = false;
                return Err(error);
            }
        };
        session.state.lock().await.compacting = false;
        let why = refusal.map(|why| format!(" ({why})")).unwrap_or_default();
        Err(DriverError::Unsupported(format!("Muse Code has nothing to compact in this conversation yet{why}.")))
    }

    async fn interrupt(&self) -> Result<()> {
        let session = &self.0;
        let (native, turns, compacting) = {
            let state = session.state.lock().await;
            (state.session.clone(), state.turn.as_ref().map(state::Turn::ids).unwrap_or_default(), state.compacting)
        };
        if compacting {
            session.command("turn/cancel", json!({ "sessionId": native })).await?;
        }
        // A turn queued behind one Muse started itself runs second, so both stop.
        for turn in turns {
            session.command("turn/interrupt", json!({ "sessionId": native, "turnId": turn })).await?;
        }
        Ok(())
    }

    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()> {
        if let Some(refusal) = mode_refusal(mode) {
            return Err(refusal);
        }
        let previous = std::mem::replace(&mut self.0.wanted.lock().await.mode, mode);
        let sandboxed = |mode| mode != PermissionMode::FullAccess;
        let changed = if sandboxed(previous) == sandboxed(mode) {
            self.0.apply_posture().await
        } else {
            Err(DriverError::Unsupported("Muse Code sets its sandbox when it starts, so this mode needs a new session.".into()))
        };
        if changed.is_err() {
            self.0.wanted.lock().await.mode = previous;
        }
        changed
    }

    async fn set_interaction_mode(&self, mode: InteractionMode) -> Result<()> {
        self.0.wanted.lock().await.plan = mode == InteractionMode::Plan;
        self.0.apply_posture().await
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        self.0.wanted.lock().await.model = Some(model.to_owned());
        // A running turn keeps its model; the next one switches.
        if self.0.state.lock().await.turn.is_some() { Ok(()) } else { self.0.apply_model().await }
    }

    async fn set_effort(&self, effort: &str) -> Result<()> {
        self.0.wanted.lock().await.effort = Some(effort.to_owned());
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()> {
        let session = &self.0;
        let (native, questions) = {
            let mut state = session.state.lock().await;
            (state.session.clone(), state.questions.remove(request_id))
        };
        if let Some(questions) = questions {
            let answers = match decision {
                ApprovalDecision::Submit { response } => items::answers(&questions, response),
                _ => Vec::new(),
            };
            let (method, params) = if answers.is_empty() {
                ("userInput/cancel", json!({ "sessionId": native, "userInputId": request_id }))
            } else {
                ("userInput/answer", json!({ "sessionId": native, "userInputId": request_id, "answers": answers }))
            };
            return match session.command(method, params).await {
                Ok(_) => Ok(()),
                Err(error) => {
                    session.state.lock().await.questions.insert(request_id.to_owned(), questions);
                    Err(error)
                }
            };
        }
        let (allow, remember, feedback) = match decision {
            ApprovalDecision::AllowOnce => (true, false, None),
            ApprovalDecision::AllowAlways => (true, true, None),
            ApprovalDecision::Deny { reason } => {
                let ended = crate::approval_end_message(reason.as_deref());
                (false, false, ended.map(str::to_owned).or_else(|| reason.clone()))
            }
            ApprovalDecision::Submit { .. } => {
                return Err(DriverError::Unsupported("This Muse Code request takes Allow or Deny.".into()));
            }
        };
        let command = {
            let mut state = session.state.lock().await;
            if !state.approvals.contains_key(request_id) {
                return Err(DriverError::Unsupported("Muse Code is no longer waiting for this answer.".into()));
            }
            state.decide(request_id, allow, remember, feedback.as_deref())
        };
        let command = command.ok_or_else(|| DriverError::Unsupported("Muse Code didn't offer that answer.".into()))?;
        let decided = session.command("approval/decide", command).await;
        if decided.is_err() {
            session.state.lock().await.undecide(request_id);
        }
        decided.map(|_| ())
    }

    async fn stop_runtime_task(&self, task: &RuntimeTask) -> Result<()> {
        let found = self.0.state.lock().await.stoppable(&task.id);
        let (native, subagent, item) = found.ok_or_else(|| DriverError::Unsupported("Muse Code no longer runs this task.".into()))?;
        let (method, params) = match subagent {
            Some(subagent) => ("subagent/stop", json!({ "sessionId": native, "subagentId": subagent, "reason": "Stopped by the user" })),
            None => ("task/stop", json!({ "sessionId": native, "taskId": item })),
        };
        self.0.command(method, params).await.map(|_| ())
    }

    async fn close(&self) -> Result<()> {
        self.0.host.child.close().await;
        Ok(())
    }
}
