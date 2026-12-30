//! The MCP gateway (#201): MCP servers configured once on this machine and brokered to its threads'
//! agents through the session-scoped `koko` server (`native_tools_mcp.rs`). See
//! `koko_protocol::mcp_gateway` for the trust model.
//!
//! - **Configuration** lives in `mcp_gateway.json` in the data folder, never in Settings, so it is
//!   never shared with other machines and an older client can't write over it. Secret values are in
//!   the secret store under `mcp-gateway.<server>.<env|header>.<NAME>`; the file only marks them.
//! - **Scope** decides the tools a session lists, at its start. The thread's session identity
//!   carries a digest of its in-scope servers, so a change applies from the next turn and never
//!   reaches a turn already running. Each call is checked against the scope again.
//! - **One process per stdio server**, shared by every thread that uses it. A start that finishes
//!   after its server was removed, disabled or saved, or after shutdown began, is stopped without
//!   being registered; a call rechecks its scope after any start, before it is sent.
//! - **Operations** are journaled in the store before they are sent (`koko_store::mcp_gateway`).

mod client;
pub(crate) mod found;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use chrono::Utc;
use koko_drivers::NativeToolDefinition;
use koko_protocol::*;
use koko_store::{McpGatewayClaim, Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use client::{ClientError, Connection, Endpoint, ServerFailure, ServerTool};

/// The thread notice for servers a session started without, naming each one; None when none failed.
pub(crate) fn left_out_notice(failed: &[String]) -> Option<String> {
    let (last, rest) = failed.split_last()?;
    let names = if rest.is_empty() { last.clone() } else { format!("{} and {last}", rest.join(", ")) };
    let (their, them) = if rest.is_empty() { ("its", "it") } else { ("their", "them") };
    Some(format!("{names} didn't start, so this session runs without {their} tools. Check {them} in Settings, Tools."))
}

const FILE_NAME: &str = "mcp_gateway.json";
/// How long a session start waits for one server (it is tried twice).
const SESSION_START_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a check, or a call that has to start its server, waits for it.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// Consecutive stdio start failures or unexpected exits before starts pause. A session start
/// tries twice, so this leaves room for a transient failure without respawning endlessly.
const BACKOFF_THRESHOLD: u32 = 3;
/// The first pause after the threshold; each further consecutive failure doubles it to the cap.
const BACKOFF_FIRST: Duration = Duration::from_secs(5);
const BACKOFF_CAP: Duration = Duration::from_secs(300);
/// How long one tool call may take. The `koko` endpoint bounds the whole request a little above this.
pub(crate) const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// The longest tool name an agent can be given. Claude Code names it `mcp__koko__<name>`, and model
/// APIs take at most 64 characters.
const MAX_AGENT_TOOL_NAME: usize = 53;
const MAX_DESCRIPTION: usize = 2048;
/// Operations kept in the journal.
const JOURNAL_KEEP: usize = 2000;
/// Total tools one session may list, the bridge's limit.
pub(crate) const MAX_SESSION_TOOLS: usize = 64;
/// The longest header value a server may carry, resolved. Generous for long tokens, bounded so a
/// stored or expanded value cannot grow without limit.
pub(crate) const MAX_HEADER_VALUE_BYTES: usize = 16 * 1024;

/// Where secret values come from. The daemon's secret store in production.
pub(crate) trait Secrets: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>>;
    fn put(&self, name: &str, value: &str) -> Result<()>;
    fn delete(&self, name: &str) -> Result<()>;
}

struct InstalledSecrets;

impl Secrets for InstalledSecrets {
    fn get(&self, name: &str) -> Result<Option<String>> {
        let store = crate::secret_store::installed().context("The secret store is unavailable on this machine.")?;
        Ok(store.get(name)?.map(|value| value.expose().to_owned()))
    }

    fn put(&self, name: &str, value: &str) -> Result<()> {
        let store = crate::secret_store::installed().context("The secret store is unavailable on this machine.")?;
        store.put(name, value, &crate::secret_store::SecretSource::Local)
    }

    fn delete(&self, name: &str) -> Result<()> {
        if let Some(store) = crate::secret_store::installed() {
            store.delete(name)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct GatewayFile {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    servers: Vec<McpGatewayServer>,
}

struct Running {
    fingerprint: String,
    /// When this process was registered, so a thread's release stops only the processes that
    /// session could have used, never one a newer session of the thread has just started.
    started_at: Instant,
    /// When a thread last started or called through it, or a call through it ended: an idle
    /// process is stopped (#834).
    last_used: std::sync::Mutex<Instant>,
    /// Calls being answered through it right now. A process with a call in flight is never
    /// stopped for being idle, however long the call takes.
    in_flight: AtomicUsize,
    /// The configured transport alone, so a restart on resolved values alone can say so.
    template: String,
    connection: Connection,
    /// The cached tool list, swapped whole when the server announces a change and the re-list
    /// succeeds, so a call in flight never sees a half-updated list.
    tools: std::sync::RwLock<Vec<ServerTool>>,
    /// The tool-list-changed generation `tools` was read at.
    listed_generation: AtomicU64,
    /// One re-list at a time; a burst of notifications coalesces behind it.
    relisting: tokio::sync::Mutex<()>,
}

impl Running {
    fn tools(&self) -> Vec<ServerTool> {
        self.tools.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn touch(&self) {
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    fn idle_for(&self) -> Duration {
        self.last_used.lock().unwrap_or_else(|e| e.into_inner()).elapsed()
    }

    /// Whether it has gone unused for `quiet` with nothing in flight.
    fn idle(&self, quiet: Duration) -> bool {
        self.in_flight.load(Ordering::SeqCst) == 0 && self.idle_for() >= quiet
    }
}

/// Counts a call as in flight for as long as it lives, and marks the process used when it ends.
struct InFlight(Arc<Running>);

impl InFlight {
    fn new(running: &Arc<Running>) -> Self {
        running.in_flight.fetch_add(1, Ordering::SeqCst);
        running.touch();
        Self(running.clone())
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0.touch();
        self.0.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A stdio server's consecutive failures, remembered so a crash loop is not respawned at every
/// session start and call. Tied to the fingerprint that failed: changed settings or resolved
/// values start again with a clean count, as do a save, a manual check and a successful start.
struct Backoff {
    fingerprint: String,
    failures: u32,
    /// While this is ahead, starts fail fast instead of spawning. The count is kept past it, so
    /// the next failure pauses longer.
    retry_at: Option<Instant>,
    /// The last failure as an agent may see it: never the server's error output, which stays on
    /// its problem card in Settings.
    shared_problem: String,
}

#[derive(Clone)]
pub(crate) struct McpGateway {
    inner: Arc<Inner>,
}

struct Inner {
    path: PathBuf,
    store: Store,
    secrets: Box<dyn Secrets>,
    config: std::sync::RwLock<GatewayFile>,
    /// Saves, one at a time.
    writes: tokio::sync::Mutex<()>,
    running: tokio::sync::Mutex<HashMap<String, Arc<Running>>>,
    starts: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Bumped whenever a server is meant to stop (removed, saved, disabled, checked, shut down).
    /// A start captures its server's generation and may only register while it is unchanged, so a
    /// stop that runs while a start is in flight is never undone by that start finishing.
    generations: std::sync::Mutex<HashMap<String, u64>>,
    shutting_down: AtomicBool,
    statuses: std::sync::Mutex<HashMap<String, McpGatewayServerStatus>>,
    backoffs: std::sync::Mutex<HashMap<String, Backoff>>,
    /// How long a local server's process may go unused before it is stopped (milliseconds,
    /// `IDLE_STOP_AFTER`). Tests shrink it.
    idle_stop_ms: AtomicU64,
}

impl McpGateway {
    pub(crate) fn open(store: Store, data_dir: &Path) -> Self {
        Self::open_with(store, data_dir, Box::new(InstalledSecrets))
    }

    pub(crate) fn open_with(store: Store, data_dir: &Path, secrets: Box<dyn Secrets>) -> Self {
        let path = data_dir.join(FILE_NAME);
        let config = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<GatewayFile>(&bytes).unwrap_or_else(|error| {
                // Never start servers from a file this build can't read; leave it for the person to fix.
                tracing::warn!(%error, "the MCP gateway's configuration could not be read; the gateway stays off");
                GatewayFile::default()
            }),
            Err(_) => GatewayFile::default(),
        };
        match store.mcp_gateway_interrupt_running() {
            Ok(0) => {}
            Ok(count) => tracing::info!(count, "marked MCP gateway calls cut off by the last stop as interrupted"),
            Err(error) => tracing::warn!(%error, "could not mark interrupted MCP gateway calls"),
        }
        let _ = store.mcp_gateway_prune(JOURNAL_KEEP);
        Self {
            inner: Arc::new(Inner {
                path,
                store,
                secrets,
                config: std::sync::RwLock::new(config),
                writes: tokio::sync::Mutex::new(()),
                running: tokio::sync::Mutex::new(HashMap::new()),
                starts: std::sync::Mutex::new(HashMap::new()),
                generations: std::sync::Mutex::new(HashMap::new()),
                shutting_down: AtomicBool::new(false),
                statuses: std::sync::Mutex::new(HashMap::new()),
                backoffs: std::sync::Mutex::new(HashMap::new()),
                idle_stop_ms: AtomicU64::new(IDLE_STOP_AFTER.as_millis() as u64),
            }),
        }
    }

    /// Stop idle local servers on a timer (#834), so a quiet daemon frees them too, not only the
    /// next start. The timer ends with the gateway.
    pub(crate) fn spawn_idle_stops(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let inner = Arc::downgrade(&self.inner);
        runtime.spawn(async move {
            let mut ticks = tokio::time::interval(IDLE_CHECK_EVERY);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticks.tick().await;
            loop {
                ticks.tick().await;
                let Some(inner) = inner.upgrade() else { return };
                let gateway = McpGateway { inner };
                if gateway.inner.shutting_down.load(Ordering::SeqCst) {
                    return;
                }
                gateway.stop_idle_processes().await;
            }
        });
    }

    fn idle_stop_after(&self) -> Duration {
        Duration::from_millis(self.inner.idle_stop_ms.load(Ordering::Relaxed))
    }

    fn config(&self) -> GatewayFile {
        self.inner.config.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn server(&self, name: &str) -> Option<McpGatewayServer> {
        self.inner.config.read().unwrap_or_else(|e| e.into_inner()).servers.iter().find(|s| s.name == name).cloned()
    }

    // ---- what clients see ----

    pub(crate) fn view(&self) -> McpGatewayView {
        let config = self.config();
        let servers = config.servers.iter().map(|server| self.server_view(&config, server)).collect();
        McpGatewayView { enabled: config.enabled, servers, max_servers: MCP_GATEWAY_MAX_SERVERS as u32 }
    }

    fn server_view(&self, config: &GatewayFile, server: &McpGatewayServer) -> McpGatewayServerView {
        let mut status = self.inner.statuses.lock().unwrap_or_else(|e| e.into_inner()).get(&server.name).cloned().unwrap_or_default();
        if !config.enabled || !server.enabled {
            status = McpGatewayServerStatus { state: McpGatewayServerState::Off, checked_at: status.checked_at, ..Default::default() };
        } else if status.state == McpGatewayServerState::Unknown || status.state == McpGatewayServerState::Off {
            status.state = McpGatewayServerState::NotRunning;
        }
        if status.state == McpGatewayServerState::Failed
            && let Some((remaining, _)) = self.cooling_down(server, &self.fingerprint(server))
        {
            let problem = status.problem.take().unwrap_or_else(|| "It didn't start.".to_owned());
            status.problem = Some(format!("{problem} Koko will retry in {}; check it to try now.", retry_phrase(remaining)));
        }
        status.missing_secrets = self.missing_secrets(server);
        status.missing_variables = missing_variables(server);
        McpGatewayServerView { server: redacted(server), status, per_thread: server.per_thread() }
    }

    fn missing_secrets(&self, server: &McpGatewayServer) -> Vec<String> {
        secret_values(server).filter(|(secret, _)| !matches!(self.inner.secrets.get(secret), Ok(Some(_)))).map(|(_, label)| label).collect()
    }

    pub(crate) fn operations(&self, params: McpGatewayOperationsParams) -> Result<McpGatewayOperationsResult> {
        let limit = params.limit.unwrap_or(50).clamp(1, 500) as usize;
        Ok(McpGatewayOperationsResult {
            operations: self.inner.store.mcp_gateway_operations(params.server.as_deref(), params.thread_id, limit)?,
        })
    }

    // ---- changes ----

    pub(crate) async fn set_enabled(&self, enabled: bool) -> Result<McpGatewayView> {
        let _write = self.inner.writes.lock().await;
        let mut config = self.config();
        config.enabled = enabled;
        self.persist(config)?;
        if !enabled {
            self.stop_all().await;
        }
        Ok(self.view())
    }

    /// The servers the agents' own settings name, masked for a client.
    pub(crate) fn found(&self, found: &[found::Found]) -> McpGatewayFoundResult {
        let configured = self.config().servers;
        McpGatewayFoundResult { servers: found.iter().map(|f| found::masked(f, &configured)).collect() }
    }

    /// Save a server. `found` is the real transport of the agent-config server the user is adding
    /// ([`McpGatewaySaveServerParams::found`]): a secret left empty is copied from it.
    pub(crate) async fn save_server(
        &self,
        params: McpGatewaySaveServerParams,
        found: Option<&McpGatewayTransport>,
    ) -> Result<McpGatewayView> {
        let _write = self.inner.writes.lock().await;
        let McpGatewaySaveServerParams { mut server, previous_name, found: found_ref } = params;
        ensure!(found_ref.is_none() || found.is_some(), "That server is no longer in the agent's settings.");
        server.name = server.name.trim().to_owned();
        validate(&server)?;
        let mut config = self.config();
        let replaced_name = previous_name.as_deref().unwrap_or(&server.name).to_owned();
        let previous = config.servers.iter().find(|s| s.name == replaced_name).cloned();
        ensure!(previous_name.is_none() || previous.is_some(), "There is no server named {replaced_name} to rename.");
        ensure!(
            replaced_name == server.name || !config.servers.iter().any(|s| s.name == server.name),
            "A server named {} already exists. Choose another name.",
            server.name
        );
        ensure!(
            previous.is_some() || config.servers.len() < MCP_GATEWAY_MAX_SERVERS,
            "This machine already has {MCP_GATEWAY_MAX_SERVERS} servers. Remove one first."
        );
        // Secrets: a typed value goes to the secret store; an empty one keeps the stored value, which
        // moves with a rename. Values that are no longer named are deleted afterwards.
        let mut written: Vec<String> = Vec::new();
        let mut kept: Vec<String> = Vec::new();
        let new_name = server.name.clone();
        let result = (|| -> Result<()> {
            for (kind, key, value) in values_mut(&mut server) {
                if !value.secret {
                    ensure!(value.value.is_some(), "Enter a value for {key}, or mark it secret.");
                    continue;
                }
                let target = secret_name(&new_name, kind.label(), &key);
                match value.value.take().filter(|v| !v.is_empty()) {
                    Some(text) => {
                        ensure!(!text.contains("${"), "A secret value can't read the environment. Enter the value itself for {key}.");
                        self.inner.secrets.put(&target, &text)?;
                        written.push(target.clone());
                    }
                    None => {
                        let source = secret_name(&replaced_name, kind.label(), &key);
                        let (stored, copied) = match self.inner.secrets.get(&source)? {
                            Some(stored) => (stored, false),
                            None => {
                                let copied = found
                                    .and_then(|transport| found_value(transport, kind, &key))
                                    .ok_or_else(|| anyhow!("Enter the secret value for {key}."))?;
                                ensure!(
                                    !copied.contains("${"),
                                    "A secret value can't read the environment. Enter the value itself for {key}."
                                );
                                (copied, true)
                            }
                        };
                        if source != target || copied {
                            self.inner.secrets.put(&target, &stored)?;
                            written.push(target.clone());
                        }
                    }
                }
                kept.push(target);
            }
            Ok(())
        })();
        if let Err(error) = result {
            for name in written.iter().filter(|name| !previous.as_ref().is_some_and(|p| secret_names(p).any(|old| &old == *name))) {
                let _ = self.inner.secrets.delete(name);
            }
            return Err(error);
        }
        match config.servers.iter_mut().find(|s| s.name == replaced_name) {
            Some(slot) => *slot = server.clone(),
            None => config.servers.push(server.clone()),
        }
        self.persist(config)?;
        if let Some(previous) = &previous {
            for name in secret_names(previous).filter(|name| !kept.contains(name)) {
                let _ = self.inner.secrets.delete(&name);
            }
        }
        // A changed server starts again from its new settings when it is next needed, with no
        // failure count carried over from the settings it replaces.
        self.clear_backoff(&replaced_name);
        self.clear_backoff(&server.name);
        self.stop(&replaced_name).await;
        if replaced_name != server.name {
            self.inner.statuses.lock().unwrap_or_else(|e| e.into_inner()).remove(&replaced_name);
        }
        self.set_status(&server.name, McpGatewayServerStatus { state: McpGatewayServerState::NotRunning, ..Default::default() });
        Ok(self.view())
    }

    pub(crate) async fn remove_server(&self, name: &str) -> Result<McpGatewayView> {
        let _write = self.inner.writes.lock().await;
        let mut config = self.config();
        let Some(index) = config.servers.iter().position(|s| s.name == name) else { bail!("There is no server named {name}.") };
        let removed = config.servers.remove(index);
        self.persist(config)?;
        self.stop(name).await;
        for secret in secret_names(&removed) {
            let _ = self.inner.secrets.delete(&secret);
        }
        self.inner.statuses.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
        self.clear_backoff(name);
        Ok(self.view())
    }

    /// Start the server again now and list its tools.
    pub(crate) async fn check(&self, name: &str) -> Result<McpGatewayServerView> {
        let server = self.server(name).ok_or_else(|| anyhow!("There is no server named {name}."))?;
        let config = self.config();
        if config.enabled && server.enabled {
            // A manual check is the escape hatch from a cooldown: it always attempts a start.
            self.clear_backoff(name);
            self.stop(name).await;
            let _ = self.ensure(&server, None, CHECK_TIMEOUT).await;
            // A per-thread server is started only to see that it works: no thread uses this process.
            if server.per_thread() {
                self.stop_slot(name).await;
            }
        }
        Ok(self.server_view(&config, &server))
    }

    fn persist(&self, config: GatewayFile) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(&config)?;
        write_private(&self.inner.path, &bytes).context("Koko couldn't save the MCP gateway's settings.")?;
        *self.inner.config.write().unwrap_or_else(|e| e.into_inner()) = config;
        Ok(())
    }

    // ---- sessions ----

    /// The servers a session of `thread` may list, by name, when the gateway gives it any.
    fn servers_for(&self, thread: &Thread) -> Vec<McpGatewayServer> {
        let config = self.config();
        if !config.enabled || !eligible(thread) {
            return Vec::new();
        }
        let mut servers: Vec<_> = config
            .servers
            .into_iter()
            .filter(|s| s.enabled && s.scope.includes(thread.project_id, thread.id, thread.provider.kind))
            .collect();
        servers.sort_by(|a, b| a.name.cmp(&b.name));
        servers
    }

    /// What the thread's session identity carries, so a session restarts when its servers change.
    /// `None` when the gateway gives the thread nothing, which leaves existing identities unchanged.
    pub(crate) fn scope_digest(&self, thread: &Thread) -> Option<String> {
        let servers = self.servers_for(thread);
        if servers.is_empty() {
            return None;
        }
        let parts: Vec<(String, String)> = servers.iter().map(|s| (s.name.clone(), self.fingerprint(s))).collect();
        let digest = Sha256::digest(serde_json::to_vec(&parts).unwrap_or_default());
        Some(digest.iter().map(|b| format!("{b:02x}")).collect())
    }

    /// The tools a new session of `thread` lists, at most `room` of them. A server that does not
    /// start is tried once more, then left out: the session starts without it. While a stdio
    /// server is cooling down after repeated failures neither try spawns it.
    #[cfg(test)]
    pub(crate) async fn session_tools(&self, thread: &Thread, room: usize) -> Vec<NativeToolDefinition> {
        self.session_start(thread, room).await.0
    }

    /// [`Self::session_tools`], plus the names of the servers that failed both tries, so the turn
    /// can say which servers it started without (#1178). A server removed, turned off or edited
    /// while it was starting is not a failure and is not named.
    pub(crate) async fn session_start(&self, thread: &Thread, room: usize) -> (Vec<NativeToolDefinition>, Vec<String>) {
        let servers = self.servers_for(thread);
        if servers.is_empty() || room == 0 {
            return (Vec::new(), Vec::new());
        }
        let started = futures::future::join_all(servers.iter().map(|server| async move {
            let thread_id = server.per_thread().then_some(thread.id);
            match self.ensure(server, thread_id, SESSION_START_TIMEOUT).await {
                Ok(running) => Some(running),
                Err(_) => self.ensure(server, thread_id, SESSION_START_TIMEOUT).await.ok(),
            }
        }))
        .await;
        // A server removed, disabled or narrowed away while it was starting is not listed either.
        let current: HashMap<String, String> = self.servers_for(thread).iter().map(|s| (s.name.clone(), self.fingerprint(s))).collect();
        let mut tools = Vec::new();
        let mut failed = Vec::new();
        for (server, running) in servers.iter().zip(started) {
            if running.is_none() && current.contains_key(&server.name) {
                failed.push(server.name.clone());
            }
            let Some(running) = running.filter(|running| current.get(&server.name) == Some(&running.fingerprint)) else {
                tracing::info!(server = %server.name, thread_id = %thread.id, "an MCP gateway server did not start; the session starts without it");
                continue;
            };
            for tool in &running.tools() {
                let Some(definition) = agent_tool(&server.name, tool) else { continue };
                if tools.len() >= room {
                    tracing::info!(server = %server.name, tool = %tool.name, "left out of a session: the session lists as many tools as it can");
                    continue;
                }
                tools.push(definition);
            }
        }
        (tools, failed)
    }

    /// Run one tool call for `thread`'s session. Journaled before it is sent; a call id this session
    /// already sent is never sent again.
    pub(crate) async fn call(&self, thread: &Thread, session_id: &str, call_id: &str, agent_name: &str, arguments: Value) -> Result<Value> {
        let (server_name, tool) = split_tool_name(agent_name).ok_or_else(|| anyhow!("{agent_name} is not a gateway tool."))?;
        // The scope is read again: a server turned off or narrowed away since the session started is refused.
        let server = self
            .servers_for(thread)
            .into_iter()
            .find(|s| s.name == server_name)
            .ok_or_else(|| anyhow!("The {server_name} server is no longer available to this thread."))?;
        let operation = match self.inner.store.mcp_gateway_claim(session_id, call_id, thread.id, server_name, tool)? {
            McpGatewayClaim::Started(id) => id,
            McpGatewayClaim::Seen(seen) => bail!(
                "This call was already sent (operation {}, {}). Koko never sends a call twice; check the server's state, then make a new call if needed.",
                seen.id,
                seen.state.as_str()
            ),
        };
        let outcome = async {
            let thread_id = server.per_thread().then_some(thread.id);
            let running = self.ensure(&server, thread_id, CHECK_TIMEOUT).await?;
            // Authorization is read again after the start (and any secret fetch inside it): a scope
            // revoked, a server removed or disabled, or a registration a stop already took away
            // while the server was starting blocks the call instead of sending it.
            let still_allowed =
                self.servers_for(thread).iter().any(|s| s.name == server_name && self.fingerprint(s) == running.fingerprint);
            let slot = slot_key(server_name, thread_id);
            let still_registered = self.inner.running.lock().await.get(&slot).is_some_and(|current| Arc::ptr_eq(current, &running));
            if !still_allowed || !still_registered {
                bail!("The {server_name} server is no longer available to this thread.");
            }
            // A tool the server removed (and announced) is no longer offered, so it is not sent.
            if !running.tools().iter().any(|listed| listed.name == tool && agent_tool(server_name, listed).is_some()) {
                bail!("The {server_name} server no longer offers the {tool} tool.");
            }
            let _in_flight = InFlight::new(&running);
            match tokio::time::timeout(CALL_TIMEOUT, running.connection.call_tool(tool, arguments, &thread.cwd)).await {
                Ok(Ok(result)) => Ok(result),
                Ok(Err(error)) => {
                    if running.connection.alive() {
                        Err(error)
                    } else {
                        // The crash's error output stays on the server's problem card in
                        // Settings (see `forget`); the agent and the journal get this instead.
                        self.forget(&server.name, &running, &error).await;
                        Err(anyhow!("The {server_name} server stopped while answering. The details are in Settings, under Tools."))
                    }
                }
                Err(_) => Err(anyhow!("The {server_name} server didn't answer within {} seconds.", CALL_TIMEOUT.as_secs())),
            }
        }
        .await;
        match outcome {
            Ok(result) => {
                let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let blocks = content_of(&result);
                let state = if is_error { McpGatewayOperationState::Failed } else { McpGatewayOperationState::Completed };
                let problem = is_error.then(|| client::bounded(&text_of(&blocks), 500));
                let _ = self.inner.store.mcp_gateway_finish(operation, state, problem.as_deref());
                if is_error {
                    bail!("{}", text_of(&blocks));
                }
                Ok(json!({ crate::computer::CONTENT_KEY: blocks }))
            }
            Err(error) => {
                let _ = self.inner.store.mcp_gateway_finish(operation, McpGatewayOperationState::Failed, Some(&error.to_string()));
                Err(error)
            }
        }
    }

    // ---- processes ----

    fn start_lock(&self, name: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.inner.starts.lock().unwrap_or_else(|e| e.into_inner()).entry(name.to_owned()).or_default().clone()
    }

    fn generation(&self, name: &str) -> u64 {
        self.inner.generations.lock().unwrap_or_else(|e| e.into_inner()).get(name).copied().unwrap_or(0)
    }

    /// Record that `name` is meant to stop: a start already in flight for it may no longer register.
    /// Bumped before the running map is touched, so a start either registers first (and the stop
    /// then removes it) or sees the new generation and closes without registering.
    fn bump_generation(&self, name: &str) {
        *self.inner.generations.lock().unwrap_or_else(|e| e.into_inner()).entry(name.to_owned()).or_default() += 1;
    }

    /// Whether the slot a start captured is still the current one: the gateway is not shutting
    /// down, no stop has been asked for since, the gateway and the server are still on, and the
    /// configured transport is still the one being started.
    fn slot_current(&self, name: &str, fingerprint: &str, generation: u64) -> bool {
        if self.inner.shutting_down.load(Ordering::SeqCst) || self.generation(name) != generation {
            return false;
        }
        let config = self.config();
        config.enabled && config.servers.iter().any(|s| s.name == name && s.enabled && self.fingerprint(s) == fingerprint)
    }

    fn stale_start(name: &str) -> anyhow::Error {
        anyhow!("The {name} server was turned off, removed or changed while it was starting.")
    }

    /// Start `server`, or reuse its running process: the one every thread shares, or with `thread_id` the one of
    /// that thread (`McpGatewayServer::per_thread`). Status, cooldown and stops stay per server.
    async fn ensure(&self, server: &McpGatewayServer, thread_id: Option<ThreadId>, timeout: Duration) -> Result<Arc<Running>> {
        let slot = slot_key(&server.name, thread_id);
        // The process about to be used is not idle, whatever its last use: it is reused, not restarted.
        self.stop_idle_processes_except(Some(&slot)).await;
        let lock = self.start_lock(&slot);
        let _starting = lock.lock().await;
        let fingerprint = self.fingerprint(server);
        let template = template_fingerprint(server);
        let generation = self.generation(&server.name);
        // A snapshot taken before a remove, disable or save must not start the server at all.
        if !self.slot_current(&server.name, &fingerprint, generation) {
            return Err(Self::stale_start(&server.name));
        }
        let existing = self.inner.running.lock().await.get(&slot).cloned();
        let mut credential_restart = false;
        if let Some(running) = existing {
            if running.fingerprint == fingerprint && running.connection.alive() {
                running.touch();
                self.refresh_tools(server, &running, timeout).await;
                return Ok(running);
            }
            credential_restart = running.connection.alive() && running.template == template;
            // A registration that died on its own is an unexpected exit and counts towards the
            // cooldown; one replaced because its values changed does not. Its error output is
            // read before it is closed, for the problem card in Settings only.
            let died = running.fingerprint == fingerprint && !running.connection.alive() && is_stdio(server);
            let said = if died { running.connection.stderr_tail().await } else { String::new() };
            // Replacing a dead or changed registration is this start's own work, not a stop
            // asked for from outside, so it does not bump the generation.
            self.stop_slot(&slot).await;
            if died && self.slot_current(&server.name, &fingerprint, generation) {
                let shared = format!("The {} server stopped unexpectedly. The details are in Settings, under Tools.", server.name);
                self.record_failure(server, &fingerprint, shared);
                let problem = if said.is_empty() {
                    "The server stopped unexpectedly.".to_owned()
                } else {
                    format!("The server stopped unexpectedly. It said: {said}")
                };
                self.set_status(&server.name, failed(McpGatewayServerState::Failed, problem));
            }
        }
        // Cooling down: fail fast with the last failure instead of spawning again. Checked after
        // a live registration above, so a running server is never refused, and before the secret
        // check, so a paused server does not wait on anything.
        if let Some((remaining, shared)) = self.cooling_down(server, &fingerprint) {
            bail!("{shared} Koko will retry in {}; check it in Settings, under Tools, to try now.", retry_phrase(remaining));
        }
        let missing = self.missing_secrets(server);
        let missing_vars = missing_variables(server);
        if !missing.is_empty() || !missing_vars.is_empty() {
            let problem = missing_problem(&missing, &missing_vars);
            if self.slot_current(&server.name, &fingerprint, generation) {
                self.set_status(&server.name, failed(McpGatewayServerState::Failed, problem.clone()));
            }
            bail!(problem);
        }
        let opened = async {
            let endpoint = self.endpoint(server, thread_id.is_some())?;
            // Secrets are resolved by now; if the server was stopped meanwhile, do not spawn it.
            if !self.slot_current(&server.name, &fingerprint, generation) {
                return Err(Self::stale_start(&server.name));
            }
            let connection = Connection::open(endpoint, timeout).await?;
            let listed_generation = connection.tools_changed_generation();
            match tokio::time::timeout(timeout, connection.list_tools()).await {
                Ok(Ok(tools)) => Ok((connection, tools, listed_generation)),
                Ok(Err(error)) => Err(connection.explain(error).await),
                Err(_) => Err(connection.explain(anyhow!("The server didn't list its tools within {} seconds.", timeout.as_secs())).await),
            }
        }
        .await;
        match opened {
            Ok((connection, tools, listed_generation)) => {
                let omitted: Vec<String> = tools.iter().filter(|t| agent_tool(&server.name, t).is_none()).map(|t| t.name.clone()).collect();
                let running = Arc::new(Running {
                    fingerprint: fingerprint.clone(),
                    started_at: Instant::now(),
                    last_used: std::sync::Mutex::new(Instant::now()),
                    in_flight: AtomicUsize::new(0),
                    template: template.clone(),
                    connection,
                    tools: std::sync::RwLock::new(tools),
                    listed_generation: AtomicU64::new(listed_generation),
                    relisting: tokio::sync::Mutex::new(()),
                });
                // Currency and registration are one step under the running lock: a stop bumps the
                // generation before taking that lock, so it either runs first (this start sees the
                // bump and never registers) or after (it removes what was just registered). The
                // status is written in the same step, so a stale start cannot overwrite the
                // status a remove, disable or save left behind.
                let mut map = self.inner.running.lock().await;
                if !self.slot_current(&server.name, &fingerprint, generation) {
                    drop(map);
                    running.connection.close().await;
                    return Err(Self::stale_start(&server.name));
                }
                map.insert(slot.clone(), running.clone());
                self.clear_backoff(&server.name);
                self.set_status(
                    &server.name,
                    McpGatewayServerStatus {
                        state: McpGatewayServerState::Connected,
                        problem: credential_restart.then(|| "Restarted after a credential change.".to_string()),
                        tools: running.tools().iter().map(|t| t.name.clone()).collect(),
                        omitted_tools: omitted,
                        checked_at: Some(Utc::now()),
                        ..Default::default()
                    },
                );
                drop(map);
                Ok(running)
            }
            Err(error) => {
                // A start that failed after its server was stopped leaves the newer status alone
                // and does not count: it was stopped, not crash-looping.
                if self.slot_current(&server.name, &fingerprint, generation) {
                    let state = if error.downcast_ref::<ClientError>().is_some() {
                        McpGatewayServerState::NeedsSignIn
                    } else {
                        McpGatewayServerState::Failed
                    };
                    self.set_status(&server.name, failed(state, problem_of(&error)));
                    if is_stdio(server) {
                        self.record_failure(server, &fingerprint, shared_problem(&server.name, &error));
                    }
                }
                Err(shared_error(&server.name, error))
            }
        }
    }

    /// What a server is, for "did it change": its transport plus the values it resolves to
    /// right now, through a keyed, memory-only digest. Rotating a stored secret or changing
    /// a daemon environment value a template reads therefore restarts the server on next
    /// use, while no value or reversible form of it is stored or logged: the key never
    /// leaves this process and the digest is all that is kept.
    fn fingerprint(&self, server: &McpGatewayServer) -> String {
        static KEY: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();
        let key = KEY.get_or_init(|| {
            let mut key = [0u8; 32];
            key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
            key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
            key
        });
        let mut hasher = Sha256::new();
        hasher.update(key);
        let mut part = |bytes: &[u8]| {
            hasher.update((bytes.len() as u64).to_le_bytes());
            hasher.update(bytes);
        };
        part(template_fingerprint(server).as_bytes());
        let (kind, values) = match &server.transport {
            McpGatewayTransport::Stdio { command, args, cwd, env } => {
                part(expand(command).as_bytes());
                for arg in args {
                    part(expand(arg).as_bytes());
                }
                part(cwd.as_deref().map(expand).unwrap_or_default().as_bytes());
                (ValueKind::Env, env)
            }
            McpGatewayTransport::Http { url, headers } => {
                part(expand(url).as_bytes());
                (ValueKind::Header, headers)
            }
        };
        for (name, value) in values {
            part(name.as_bytes());
            if value.secret {
                match self.inner.secrets.get(&secret_name(&server.name, kind.label(), name)) {
                    Ok(Some(secret)) => part(secret.as_bytes()),
                    Ok(None) => part(b"\0missing"),
                    Err(_) => part(b"\0unavailable"),
                }
            } else {
                part(expand(value.value.as_deref().unwrap_or_default()).as_bytes());
            }
        }
        hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Re-list a running server's tools when it announced a change since the cached list was
    /// read. Coalesced: one re-list at a time, and a burst that arrived during it is covered by
    /// at most one more. A failed re-list keeps the previous list working and records the failure
    /// in status; the next announcement tries again.
    async fn refresh_tools(&self, server: &McpGatewayServer, running: &Arc<Running>, timeout: Duration) {
        if running.connection.tools_changed_generation() == running.listed_generation.load(Ordering::Relaxed) {
            return;
        }
        let _relisting = running.relisting.lock().await;
        let generation = running.connection.tools_changed_generation();
        if generation == running.listed_generation.load(Ordering::Relaxed) {
            return;
        }
        let listed = tokio::time::timeout(timeout, running.connection.list_tools()).await;
        // Only the still-registered server owns the status; a stop or newer start has said its own.
        let still_registered = self.inner.running.lock().await.get(&server.name).is_some_and(|current| Arc::ptr_eq(current, running));
        match listed {
            Ok(Ok(tools)) => {
                let omitted: Vec<String> = tools.iter().filter(|t| agent_tool(&server.name, t).is_none()).map(|t| t.name.clone()).collect();
                let names: Vec<String> = tools.iter().map(|t| t.name.clone()).collect();
                *running.tools.write().unwrap_or_else(|e| e.into_inner()) = tools;
                running.listed_generation.store(generation, Ordering::Relaxed);
                if still_registered {
                    self.set_status(
                        &server.name,
                        McpGatewayServerStatus {
                            state: McpGatewayServerState::Connected,
                            tools: names,
                            omitted_tools: omitted,
                            checked_at: Some(Utc::now()),
                            ..Default::default()
                        },
                    );
                }
            }
            Ok(Err(error)) => {
                running.listed_generation.store(generation, Ordering::Relaxed);
                if still_registered {
                    let tools = running.tools();
                    self.set_status(
                        &server.name,
                        McpGatewayServerStatus {
                            state: McpGatewayServerState::Connected,
                            tools: tools.iter().map(|t| t.name.clone()).collect(),
                            omitted_tools: tools.iter().filter(|t| agent_tool(&server.name, t).is_none()).map(|t| t.name.clone()).collect(),
                            problem: Some(client::bounded(
                                &format!("The server said its tools changed, but listing them again failed: {error} The previous list stays in use."),
                                600,
                            )),
                            checked_at: Some(Utc::now()),
                            ..Default::default()
                        },
                    );
                }
            }
            Err(_) => {
                running.listed_generation.store(generation, Ordering::Relaxed);
                if still_registered {
                    let tools = running.tools();
                    self.set_status(
                        &server.name,
                        McpGatewayServerStatus {
                            state: McpGatewayServerState::Connected,
                            tools: tools.iter().map(|t| t.name.clone()).collect(),
                            omitted_tools: tools.iter().filter(|t| agent_tool(&server.name, t).is_none()).map(|t| t.name.clone()).collect(),
                            problem: Some(format!(
                                "The server said its tools changed, but listing them again did not finish within {} seconds. The previous list stays in use.",
                                timeout.as_secs()
                            )),
                            checked_at: Some(Utc::now()),
                            ..Default::default()
                        },
                    );
                }
            }
        }
    }

    /// Resolve a server's values: secrets from the store, `${NAME}` reads from this daemon's environment.
    /// With `isolated`, a browser server known to take `--isolated` gets it, so its process starts from a fresh
    /// profile of its own instead of the one on disk every process would share.
    fn endpoint(&self, server: &McpGatewayServer, isolated: bool) -> Result<Endpoint> {
        // Never resolve a reference to a variable that is not set (and has no default) into
        // empty text: a blank key or bearer token would start the server misconfigured.
        let missing_vars = missing_variables(server);
        ensure!(missing_vars.is_empty(), "{}", missing_problem(&[], &missing_vars));
        let resolve = |kind: ValueKind, key: &str, value: &McpGatewayValue| -> Result<String> {
            if value.secret {
                return self
                    .inner
                    .secrets
                    .get(&secret_name(&server.name, kind.label(), key))?
                    .ok_or_else(|| anyhow!("Enter the secret value for {key}."));
            }
            Ok(expand(value.value.as_deref().unwrap_or_default()))
        };
        Ok(match &server.transport {
            McpGatewayTransport::Stdio { command, args, cwd, env } => {
                let command = expand(command);
                let program = Path::new(&command);
                let program = if program.is_absolute() {
                    ensure!(program.is_file(), "Koko can't find {command}. Check the path.");
                    program.to_path_buf()
                } else {
                    which::which(&command)
                        .map_err(|_| anyhow!("Koko can't find {command} on this computer's PATH. Enter its full path."))?
                };
                let mut resolved = BTreeMap::new();
                for (key, value) in env {
                    resolved.insert(key.clone(), resolve(ValueKind::Env, key, value)?);
                }
                let cwd = cwd.as_deref().map(expand);
                // As with the address, the expanded folder is held to the save-time rule.
                ensure!(cwd.as_ref().is_none_or(|cwd| Path::new(cwd).is_absolute()), "Give the working folder as a full path.");
                let mut args: Vec<String> = args.iter().map(|a| expand(a)).collect();
                if isolated
                    && takes_isolated_flag(server)
                    && !args.iter().any(|arg| arg == ISOLATED_FLAG || arg.starts_with("--user-data-dir"))
                {
                    args.push(ISOLATED_FLAG.into());
                }
                Endpoint::Stdio { program, args, cwd, env: resolved }
            }
            McpGatewayTransport::Http { url, headers } => {
                // A configuration stored before this check existed must fail here, at check or
                // start time, rather than send whichever colliding header happens to win.
                check_header_names(headers.keys().map(String::as_str))?;
                let mut resolved = BTreeMap::new();
                for (key, value) in headers {
                    let value = resolve(ValueKind::Header, key, value)?;
                    check_header_value(key, &value)?;
                    resolved.insert(key.clone(), value);
                }
                let url = expand(url);
                // The address may only become checkable once its references resolve, so the
                // expanded form is held to the same rule as a literal one at save time.
                check_url(&url)?;
                Endpoint::Http { url, headers: resolved }
            }
        })
    }

    async fn forget(&self, name: &str, running: &Arc<Running>, error: &anyhow::Error) {
        let mut map = self.inner.running.lock().await;
        let slot = map.iter().find(|(_, current)| Arc::ptr_eq(current, running)).map(|(slot, _)| slot.clone());
        let was_current = slot.is_some();
        if let Some(slot) = slot {
            map.remove(&slot);
        }
        drop(map);
        // What it wrote on its way out belongs to the problem card in Settings, nowhere else.
        let said = running.connection.stderr_tail().await;
        running.connection.close().await;
        // Only the registration that was still current owns the status: a stop or a newer start
        // has already said what the server's state is.
        if was_current {
            let problem = if said.is_empty() {
                format!("The server stopped: {error}")
            } else {
                format!("The server stopped: {error} It said: {said}")
            };
            self.set_status(name, failed(McpGatewayServerState::Failed, problem));
            // An unexpected exit counts towards the cooldown, under the fingerprint that died.
            if let Some(server) = self.server(name).filter(is_stdio)
                && self.fingerprint(&server) == running.fingerprint
            {
                let shared = format!("The {name} server stopped while answering. The details are in Settings, under Tools.");
                self.record_failure(&server, &running.fingerprint, shared);
            }
        }
    }

    /// Stop a server and keep a start already in flight for it from registering afterwards. The
    /// start is not waited for: it closes its own process when it finishes and sees the bump.
    async fn stop(&self, name: &str) {
        self.bump_generation(name);
        self.stop_running(name).await;
    }

    /// Close every process of `name`: the shared one and each thread's.
    async fn stop_running(&self, name: &str) {
        let running: Vec<_> = {
            let mut map = self.inner.running.lock().await;
            let slots: Vec<String> = map.keys().filter(|slot| slot_server(slot) == name).cloned().collect();
            slots.into_iter().filter_map(|slot| map.remove(&slot)).collect()
        };
        futures::future::join_all(running.iter().map(|running| running.connection.close())).await;
    }

    /// Close the one process registered at `slot`.
    async fn stop_slot(&self, slot: &str) {
        let running = self.inner.running.lock().await.remove(slot);
        if let Some(running) = running {
            running.connection.close().await;
        }
    }

    /// The thread's session ended at `released_at`: stop the processes it had of its own (#853). Shared processes
    /// keep running, and so does a process a newer session of the thread registered after the release.
    pub(crate) async fn release_thread(&self, thread_id: ThreadId, released_at: Instant) {
        let suffix = format!("{SLOT_SEPARATOR}{thread_id}");
        self.close_slots(|slot, running| slot.ends_with(&suffix) && running.started_at <= released_at).await;
    }

    /// Stop local processes that no thread has used for the quiet period and that have no call in flight
    /// (#834): a thread's own process always, so they don't pile up behind threads that went quiet without
    /// their session being released, and a shared one unless its server keeps running. A stopped shared
    /// server says why in its status, and the next session or call starts it again. A start in progress
    /// for the same process is left alone.
    pub(crate) async fn stop_idle_processes(&self) {
        self.stop_idle_processes_except(None).await;
    }

    async fn stop_idle_processes_except(&self, spare: Option<&str>) {
        let quiet = self.idle_stop_after();
        let keep: HashSet<String> = self.config().servers.iter().filter(|s| s.keep_running).map(|s| s.name.clone()).collect();
        let stopped: Vec<(String, Arc<Running>)> = {
            let mut map = self.inner.running.lock().await;
            let slots: Vec<String> = map
                .iter()
                .filter(|(slot, _)| spare != Some(slot.as_str()))
                .filter(|(slot, running)| {
                    let shared = !slot.contains(SLOT_SEPARATOR);
                    running.connection.is_stdio() && running.idle(quiet) && !(shared && keep.contains(slot_server(slot)))
                })
                .map(|(slot, _)| slot.clone())
                .collect();
            slots
                .into_iter()
                // A start holding this slot's lock is about to use or replace the process: leave it.
                .filter(|slot| self.start_lock(slot).try_lock().is_ok())
                .filter_map(|slot| map.remove(&slot).map(|running| (slot, running)))
                .collect()
        };
        for (slot, running) in stopped {
            running.connection.close().await;
            if !slot.contains(SLOT_SEPARATOR) {
                tracing::info!(server = %slot, idle_secs = quiet.as_secs(), "stopped an MCP gateway server no thread used for a while");
                self.set_status(
                    &slot,
                    McpGatewayServerStatus { state: McpGatewayServerState::NotRunning, stopped_idle: true, ..Default::default() },
                );
            }
        }
    }

    async fn close_slots(&self, matches: impl Fn(&str, &Running) -> bool) {
        let closing: Vec<_> = {
            let mut map = self.inner.running.lock().await;
            let slots: Vec<String> = map.iter().filter(|(slot, running)| matches(slot, running)).map(|(slot, _)| slot.clone()).collect();
            slots.into_iter().filter_map(|slot| map.remove(&slot)).collect()
        };
        futures::future::join_all(closing.iter().map(|running| running.connection.close())).await;
    }

    async fn stop_all(&self) {
        // Every name a start could be in flight for: configured, registered, or ever started.
        let mut names: Vec<String> = self.config().servers.iter().map(|s| s.name.clone()).collect();
        names.extend(self.inner.starts.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned());
        names.extend(self.inner.running.lock().await.keys().cloned());
        names.sort();
        names.dedup();
        for name in &names {
            self.bump_generation(name);
        }
        let all: Vec<_> = self.inner.running.lock().await.drain().map(|(_, running)| running).collect();
        // Concurrently: ending an HTTP session waits a short bound for its DELETE to be
        // answered, and several silent servers must share that bound, not stack it.
        futures::future::join_all(all.iter().map(|running| running.connection.close())).await;
    }

    /// Stop every server (daemon shutdown): stdio processes are stopped and HTTP sessions are
    /// ended with a DELETE. A start still in flight closes its own connection instead of
    /// registering it, so shutdown never waits on a slow start.
    pub(crate) async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        self.stop_all().await;
    }

    fn clear_backoff(&self, name: &str) {
        self.inner.backoffs.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
    }

    /// Count one consecutive stdio failure. Past the threshold this opens (or lengthens) the
    /// cooldown; the count itself is only cleared by a success, a save or a manual check.
    fn record_failure(&self, server: &McpGatewayServer, fingerprint: &str, shared_problem: String) {
        let mut backoffs = self.inner.backoffs.lock().unwrap_or_else(|e| e.into_inner());
        let entry = backoffs.entry(server.name.clone()).or_insert_with(|| Backoff {
            fingerprint: fingerprint.to_owned(),
            failures: 0,
            retry_at: None,
            shared_problem: String::new(),
        });
        if entry.fingerprint != fingerprint {
            *entry = Backoff { fingerprint: fingerprint.to_owned(), failures: 0, retry_at: None, shared_problem: String::new() };
        }
        entry.failures = entry.failures.saturating_add(1);
        entry.shared_problem = shared_problem;
        entry.retry_at = cooldown_for(entry.failures).map(|pause| Instant::now() + pause);
    }

    /// How long `server` still pauses before a start may spawn it again, with the last failure as
    /// an agent may see it. `None` when no cooldown is open, including one that has just expired:
    /// the failure count is kept, so a further failure pauses longer. Changed settings or
    /// resolved values clear the count instead of pausing the new configuration.
    fn cooling_down(&self, server: &McpGatewayServer, fingerprint: &str) -> Option<(Duration, String)> {
        if !is_stdio(server) {
            return None;
        }
        let mut backoffs = self.inner.backoffs.lock().unwrap_or_else(|e| e.into_inner());
        let entry = backoffs.get(&server.name)?;
        if entry.fingerprint != fingerprint {
            backoffs.remove(&server.name);
            return None;
        }
        let remaining = entry.retry_at?.saturating_duration_since(Instant::now());
        (!remaining.is_zero()).then(|| (remaining, entry.shared_problem.clone()))
    }

    fn set_status(&self, name: &str, status: McpGatewayServerStatus) {
        self.inner.statuses.lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_owned(), status);
    }
}

/// The problem as the server's card in Settings shows it, error output included. This is the one
/// place a server's stderr may appear: the card is read on this machine, by the person who
/// configured the server.
fn problem_of(error: &anyhow::Error) -> String {
    match error.downcast_ref::<ServerFailure>() {
        Some(failure) => format!("{error} It said: {}", failure.detail()),
        None => error.to_string(),
    }
}

/// The error as everyone else sees it: the agent a tool call failed for, and the journal. A
/// failure that carries the server's error output becomes a generic sentence naming the server,
/// because that output can hold tokens and the transcript and journal are shared and long-lived.
/// A failure without it (a missing secret, a command that can't be found) keeps its wording.
fn shared_problem(name: &str, error: &anyhow::Error) -> String {
    if error.downcast_ref::<ServerFailure>().is_some() {
        format!("The {name} server failed to start. The details are in Settings, under Tools.")
    } else {
        error.to_string()
    }
}

fn shared_error(name: &str, error: anyhow::Error) -> anyhow::Error {
    if error.downcast_ref::<ServerFailure>().is_some() { anyhow!(shared_problem(name, &error)) } else { error }
}

/// How long a local server's process (shared, or a thread's own) may go unused, with no call in flight,
/// before it is stopped (#834). A server can opt out with `keep_running`.
const IDLE_STOP_AFTER: Duration = Duration::from_secs(30 * 60);

/// How often idle processes are looked for.
const IDLE_CHECK_EVERY: Duration = Duration::from_secs(60);

/// Between a server's name and a thread id in a per-thread process's slot. Server names can't hold it.
const SLOT_SEPARATOR: char = '#';

/// The flag Playwright's and Chrome DevTools' servers take to run on a fresh profile of their own.
const ISOLATED_FLAG: &str = "--isolated";

/// Where a server's process is registered: under its name when shared, under its name and the thread otherwise.
fn slot_key(name: &str, thread_id: Option<ThreadId>) -> String {
    match thread_id {
        Some(thread_id) => format!("{name}{SLOT_SEPARATOR}{thread_id}"),
        None => name.to_owned(),
    }
}

/// The server a slot belongs to.
fn slot_server(slot: &str) -> &str {
    slot.split(SLOT_SEPARATOR).next().unwrap_or(slot)
}

/// Whether a server is one of those known to take `--isolated` (Playwright's and Chrome DevTools' MCP servers).
fn takes_isolated_flag(server: &McpGatewayServer) -> bool {
    let McpGatewayTransport::Stdio { command, args, .. } = &server.transport else { return false };
    std::iter::once(command).chain(args).any(|word| {
        let word = word.to_lowercase();
        ["@playwright/mcp", "chrome-devtools-mcp"].iter().any(|name| word == *name || word.starts_with(&format!("{name}@")))
    })
}

fn is_stdio(server: &McpGatewayServer) -> bool {
    matches!(server.transport, McpGatewayTransport::Stdio { .. })
}

/// The pause after `failures` consecutive failures: none below the threshold, then doubling
/// from a short first pause to the cap, so a transient failure is retried soon and a server
/// that keeps crashing is spawned at most once per cap.
fn cooldown_for(failures: u32) -> Option<Duration> {
    let past = failures.checked_sub(BACKOFF_THRESHOLD)?;
    Some(BACKOFF_FIRST.saturating_mul(1u32.checked_shl(past.min(16)).unwrap_or(u32::MAX)).min(BACKOFF_CAP))
}

/// A pause in words, rounded up so it never promises a retry sooner than it happens.
fn retry_phrase(remaining: Duration) -> String {
    let seconds = remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0);
    match seconds {
        0 | 1 => "1 second".to_owned(),
        2..=59 => format!("{seconds} seconds"),
        _ => {
            let minutes = seconds.div_ceil(60);
            if minutes == 1 { "1 minute".to_owned() } else { format!("{minutes} minutes") }
        }
    }
}

fn failed(state: McpGatewayServerState, problem: String) -> McpGatewayServerStatus {
    McpGatewayServerStatus { state, problem: Some(client::bounded(&problem, 600)), checked_at: Some(Utc::now()), ..Default::default() }
}

/// Project Coordinators keep their own MCP allow list, a thread another machine started runs with that
/// machine's tools, Pi's extension lists only Koko's own tools, and Antigravity reaches Koko through a
/// global entry that is not tied to one session's list.
pub(crate) fn eligible(thread: &Thread) -> bool {
    thread.coordinator_project_id.is_none()
        && thread.inbound.is_none()
        && !matches!(thread.provider.kind, ProviderKind::Pi | ProviderKind::Antigravity)
}

/// How long the `koko` endpoint lets a gateway tool call run: starting its server, then the call.
pub(crate) fn call_budget(name: &str) -> Option<Duration> {
    is_gateway_tool(name).then_some(CHECK_TIMEOUT + CALL_TIMEOUT + Duration::from_secs(5))
}

/// Whether an agent-facing tool name is a gateway tool (`<server>__<tool>`). Koko's own tools all
/// start with `koko_`, a prefix no server name may take.
pub(crate) fn is_gateway_tool(name: &str) -> bool {
    !name.starts_with("koko") && split_tool_name(name).is_some()
}

fn split_tool_name(name: &str) -> Option<(&str, &str)> {
    let (server, tool) = name.split_once(MCP_GATEWAY_TOOL_SEPARATOR)?;
    (mcp_gateway_valid_server_name(server) && !tool.is_empty()).then_some((server, tool))
}

/// The definition an agent gets for a server's tool, or `None` when the tool can't be offered.
fn agent_tool(server: &str, tool: &ServerTool) -> Option<NativeToolDefinition> {
    let name = format!("{server}{MCP_GATEWAY_TOOL_SEPARATOR}{}", tool.name);
    let valid = name.len() <= MAX_AGENT_TOOL_NAME && tool.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    let mut schema = tool.input_schema.clone();
    let object = schema.as_object_mut()?;
    if object.get("type").is_some_and(|t| t != "object") {
        return None;
    }
    object.insert("type".into(), json!("object"));
    if !valid {
        return None;
    }
    let summary = tool.description.trim();
    let description = if summary.is_empty() {
        format!("A tool of the {server} MCP server.")
    } else {
        format!("{} (from the {server} MCP server)", client::bounded(summary, MAX_DESCRIPTION))
    };
    Some(NativeToolDefinition { name, description, input_schema: schema })
}

fn content_of(result: &Value) -> Vec<Value> {
    let blocks: Vec<Value> = result.get("content").and_then(Value::as_array).cloned().unwrap_or_default();
    if blocks.is_empty() {
        let text = result.get("structuredContent").map(Value::to_string).unwrap_or_else(|| "The tool returned nothing.".into());
        return vec![json!({ "type": "text", "text": text })];
    }
    blocks
}

fn text_of(blocks: &[Value]) -> String {
    let text: Vec<&str> = blocks.iter().filter_map(|b| b.get("text").and_then(Value::as_str)).collect();
    if text.is_empty() { "The tool reported an error.".into() } else { text.join("\n") }
}

/// The address rule, on an expanded address: https anywhere, http only on this computer,
/// and no credentials in the address itself.
fn check_url(url: &str) -> Result<()> {
    let parsed = url::Url::parse(url).map_err(|_| anyhow!("Enter the server's full address, starting with https://."))?;
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"));
    ensure!(
        parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback),
        "Use an https:// address. Plain http:// is only for a server on this computer."
    );
    ensure!(parsed.username().is_empty() && parsed.password().is_none(), "Put credentials in a secret header, not in the address.");
    Ok(())
}

/// The variables one configured text references that are not set for this daemon and carry
/// no default, each named once. A variable set to empty text is set: it expands as it does
/// today. A reference with a default is never missing, set or not.
fn missing_in(text: &str) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("${") {
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else { break };
        let inner = &after[..end];
        let inner = inner.strip_prefix("env:").unwrap_or(inner);
        let (name, default) = match inner.split_once(":-") {
            Some((name, default)) => (name, Some(default)),
            None => (inner, None),
        };
        let valid = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if valid && default.is_none() && std::env::var(name).is_err() && !missing.iter().any(|seen| seen == name) {
            missing.push(name.to_owned());
        }
        rest = &after[end + 1..];
    }
    missing
}

/// Every missing variable a server's configuration references, across its command,
/// arguments, working folder, address, and plain environment or header values, each named
/// once in first-seen order. Secret values never read the environment, so they are not
/// scanned. Only names are collected: no expanded value can reach a status through here.
fn missing_variables(server: &McpGatewayServer) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    let mut scan = |text: &str| {
        for name in missing_in(text) {
            if !missing.contains(&name) {
                missing.push(name);
            }
        }
    };
    match &server.transport {
        McpGatewayTransport::Stdio { command, args, cwd, env } => {
            scan(command);
            for arg in args {
                scan(arg);
            }
            if let Some(cwd) = cwd {
                scan(cwd);
            }
            for value in env.values().filter(|value| !value.secret) {
                scan(value.value.as_deref().unwrap_or_default());
            }
        }
        McpGatewayTransport::Http { url, headers } => {
            scan(url);
            for value in headers.values().filter(|value| !value.secret) {
                scan(value.value.as_deref().unwrap_or_default());
            }
        }
    }
    missing
}

/// Why a server was left out for want of a value, distinguishing a secret the store does
/// not hold from an environment variable that is not set, and pointing at the fix.
fn missing_problem(secrets: &[String], variables: &[String]) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !secrets.is_empty() {
        parts.push(format!("Enter the secret value for {} and save the server again.", secrets.join(", ")));
    }
    match variables {
        [] => {}
        [one] => parts.push(format!(
            "The environment variable {one} is not set for Koko, so the server was not started. Set it, or edit the server in Settings to add a default, then check again."
        )),
        many => parts.push(format!(
            "The environment variables {} are not set for Koko, so the server was not started. Set them, or edit the server in Settings to add defaults, then check again.",
            many.join(", ")
        )),
    }
    parts.join(" ")
}

/// `${NAME}`, `${NAME:-default}` and `${env:NAME}` read this daemon's environment. Anything else is kept.
pub(crate) fn expand(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let inner = &after[..end];
        let inner = inner.strip_prefix("env:").unwrap_or(inner);
        let (name, default) = match inner.split_once(":-") {
            Some((name, default)) => (name, Some(default)),
            None => (inner, None),
        };
        let valid = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if valid {
            match std::env::var(name).ok().filter(|v| !v.is_empty()) {
                Some(value) => out.push_str(&value),
                None => out.push_str(default.unwrap_or_default()),
            }
        } else {
            out.push_str(&rest[start..start + 3 + end]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

#[derive(Clone, Copy)]
enum ValueKind {
    Env,
    Header,
}

impl ValueKind {
    fn label(self) -> &'static str {
        match self {
            ValueKind::Env => "env",
            ValueKind::Header => "header",
        }
    }
}

/// A value of the found server's real transport, by kind and key.
fn found_value(transport: &McpGatewayTransport, kind: ValueKind, key: &str) -> Option<String> {
    let values = match (transport, kind) {
        (McpGatewayTransport::Stdio { env, .. }, ValueKind::Env) => env,
        (McpGatewayTransport::Http { headers, .. }, ValueKind::Header) => headers,
        _ => return None,
    };
    values.get(key)?.value.clone().filter(|v| !v.is_empty())
}

fn values_mut(server: &mut McpGatewayServer) -> Vec<(ValueKind, String, &mut McpGatewayValue)> {
    match &mut server.transport {
        McpGatewayTransport::Stdio { env, .. } => env.iter_mut().map(|(k, v)| (ValueKind::Env, k.clone(), v)).collect(),
        McpGatewayTransport::Http { headers, .. } => headers.iter_mut().map(|(k, v)| (ValueKind::Header, k.clone(), v)).collect(),
    }
}

/// `(secret store name, label)` of every secret value.
fn secret_values(server: &McpGatewayServer) -> impl Iterator<Item = (String, String)> + '_ {
    let (kind, values) = match &server.transport {
        McpGatewayTransport::Stdio { env, .. } => (ValueKind::Env, env),
        McpGatewayTransport::Http { headers, .. } => (ValueKind::Header, headers),
    };
    values.iter().filter(|(_, v)| v.secret).map(move |(key, _)| (secret_name(&server.name, kind.label(), key), key.clone()))
}

fn secret_names(server: &McpGatewayServer) -> impl Iterator<Item = String> + '_ {
    secret_values(server).map(|(name, _)| name)
}

fn secret_name(server: &str, kind: &str, key: &str) -> String {
    format!("mcp-gateway.{server}.{kind}.{key}")
}

/// The configured transport alone, before any value is resolved.
fn template_fingerprint(server: &McpGatewayServer) -> String {
    let digest = Sha256::digest(serde_json::to_vec(&server.transport).unwrap_or_default());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// A server as a client sees it: secret values carry no value.
fn redacted(server: &McpGatewayServer) -> McpGatewayServer {
    let mut server = server.clone();
    for (_, _, value) in values_mut(&mut server) {
        if value.secret {
            value.value = None;
        }
    }
    server
}

/// Header names are case-insensitive in HTTP, so two spellings of one name would leave which
/// credential is sent to map order. Refuse the pair, naming both spellings.
fn check_header_names<'a>(names: impl Iterator<Item = &'a str>) -> Result<()> {
    let mut seen: BTreeMap<String, &str> = BTreeMap::new();
    for name in names {
        if let Some(first) = seen.insert(name.to_ascii_lowercase(), name) {
            bail!("The {first} and {name} headers are the same header with different cases. Keep one of them.");
        }
    }
    Ok(())
}

fn check_header_value(name: &str, value: &str) -> Result<()> {
    ensure!(value.len() <= MAX_HEADER_VALUE_BYTES, "The {name} header value is too long (at most {MAX_HEADER_VALUE_BYTES} bytes).");
    Ok(())
}

fn validate(server: &McpGatewayServer) -> Result<()> {
    ensure!(
        mcp_gateway_valid_server_name(&server.name),
        "Name the server with a lowercase letter, then lowercase letters, digits, '-' or '_' (at most {MCP_GATEWAY_MAX_NAME_LEN}); names starting with \"koko\" are Koko's own."
    );
    match &server.transport {
        McpGatewayTransport::Stdio { command, args, cwd, env } => {
            ensure!(!command.trim().is_empty(), "Enter the command that starts the server.");
            ensure!(args.len() <= 64 && args.iter().all(|a| a.len() <= 4096), "The server has too many or too long arguments.");
            // A reference may supply the folder; while a referenced variable is missing the
            // server cannot start anyway, and the expanded folder is checked then.
            ensure!(
                cwd.as_ref().is_none_or(|cwd| !missing_in(cwd).is_empty() || Path::new(&expand(cwd)).is_absolute()),
                "Give the working folder as a full path."
            );
            ensure!(env.len() <= 64, "The server has too many environment values.");
            for key in env.keys() {
                ensure!(
                    !key.is_empty()
                        && key.len() <= 128
                        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                        && !key.starts_with(|c: char| c.is_ascii_digit()),
                    "{key} is not a valid environment variable name."
                );
            }
        }
        McpGatewayTransport::Http { url, headers } => {
            // While a referenced variable is missing the address cannot be judged yet; the
            // server does not start until it is set, and the expanded address is checked then.
            if missing_in(url).is_empty() {
                check_url(&expand(url))?;
            }
            ensure!(headers.len() <= 32, "The server has too many headers.");
            check_header_names(headers.keys().map(String::as_str))?;
            for (key, value) in headers {
                if let Some(value) = &value.value {
                    check_header_value(key, value)?;
                }
                ensure!(
                    !key.is_empty() && key.len() <= 128 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
                    "{key} is not a valid header name."
                );
                ensure!(
                    !matches!(
                        key.to_ascii_lowercase().as_str(),
                        "content-type" | "accept" | "mcp-session-id" | "mcp-protocol-version" | "host"
                    ),
                    "Koko sets the {key} header itself."
                );
            }
        }
    }
    Ok(())
}

/// Write the configuration where only this user can read it, replacing it in one step.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension("json.tmp");
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        std::io::Write::write_all(&mut file, bytes)?;
        file.sync_all()?;
    }
    std::fs::rename(&temp, path)?;
    Ok(())
}
