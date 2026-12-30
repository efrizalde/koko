//! The gateway's MCP client: one connection to one configured server, over stdio or Streamable
//! HTTP. Only what the gateway needs: initialize, list tools, call a tool.
//!
//! Ask-back decision (#1517): roots are answered with the calling thread's folder only, and only
//! while exactly one call is in flight on the connection, so a shared process can never name
//! another thread's project. Sampling is refused always: a server never spends the person's
//! model budget. Elicitation is not offered yet, so it is refused plainly until its question
//! card lands; declining stays the default for anything not offered. A tool-list-changed
//! notification is counted so the gateway can re-list that server's tools.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures::StreamExt;
use koko_protocol::process::NoWindow;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, oneshot};

/// The protocol version the gateway asks for. Servers answer with the one they speak.
pub(crate) const PROTOCOL_VERSION: &str = "2025-06-18";
/// A server's line or response body larger than this is refused.
const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
/// The last lines a stdio server wrote to its error output, kept to explain a failed start.
const STDERR_TAIL_BYTES: usize = 2048;
/// Pages of `tools/list` read before giving up.
const MAX_TOOL_PAGES: usize = 20;
/// How long ending an HTTP session may wait for the server to answer the DELETE. Best effort:
/// a server that is slow, refuses, or never answers must not hold up a stop or shutdown.
const SESSION_DELETE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a best-effort cancellation may take before it is given up on: it must never
/// hold up the timeout path it follows.
const CANCEL_TIMEOUT: Duration = Duration::from_secs(2);

/// A failure whose explanation includes what the server wrote to its error output. Servers print
/// tokens, connection strings and signed URLs there, so the tail is kept apart from the message:
/// `Display` (what an agent is told and what the journal records) never carries it, and only the
/// server's problem card in Settings shows [`ServerFailure::detail`].
pub(crate) struct ServerFailure {
    message: String,
    detail: String,
}

// Even a stray `{:?}` in a log must not carry the server's error output.
impl std::fmt::Debug for ServerFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerFailure").field("message", &self.message).field("detail", &"<kept in Settings>").finish()
    }
}

impl ServerFailure {
    /// What the server said on its way out, for Settings only.
    pub(crate) fn detail(&self) -> &str {
        &self.detail
    }
}

impl std::fmt::Display for ServerFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ServerFailure {}

/// Why a connection failed, when the reason changes what the person should do.
#[derive(Debug, thiserror::Error)]
pub(crate) enum ClientError {
    /// HTTP 401: the server wants credentials Koko does not have.
    #[error("The server refused Koko's credentials (HTTP 401). Add its token as a secret header, then check it again.")]
    Unauthorized,
}

/// HTTP 404 to a request that carried a session id: the server has forgotten that session
/// (restart, idle expiry, a load-balancer move), so the call was not processed and may be
/// sent once more after a fresh handshake. Internal signal only; its message is the generic
/// HTTP error a second failure surfaces as.
#[derive(Debug)]
struct SessionExpired {
    method: String,
    /// The session generation the failed request carried, so concurrent failures of one
    /// expired session share a single re-initialize.
    generation: u64,
}

impl std::fmt::Display for SessionExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The server answered {} with HTTP 404.", self.method)
    }
}

impl std::error::Error for SessionExpired {}

/// A tool as the server lists it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ServerTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// How to start or reach a server, with every value already resolved.
#[derive(Clone)]
pub(crate) enum Endpoint {
    Stdio { program: std::path::PathBuf, args: Vec<String>, cwd: Option<String>, env: BTreeMap<String, String> },
    Http { url: String, headers: BTreeMap<String, String> },
}

impl std::fmt::Debug for Endpoint {
    // Values may be secrets: show only the shape.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Endpoint::Stdio { program, args, .. } => f.debug_struct("Stdio").field("program", program).field("args", &args.len()).finish(),
            Endpoint::Http { .. } => f.write_str("Http"),
        }
    }
}

pub(crate) struct Connection {
    transport: Transport,
    ask_back: Arc<AskBack>,
    next_id: AtomicU64,
    /// How many tool-list-changed notifications the server has sent. The gateway compares it with
    /// the generation its cached list was read at and re-lists once when it moves.
    tools_changed: Arc<AtomicU64>,
}

enum Transport {
    Stdio(Box<Stdio>),
    Http(Arc<Http>),
}

impl Connection {
    /// Start or reach the server and finish the handshake.
    pub(crate) async fn open(endpoint: Endpoint, timeout: Duration) -> Result<Self> {
        let tools_changed = Arc::new(AtomicU64::new(0));
        let ask_back = Arc::new(AskBack::default());
        let transport = match endpoint {
            Endpoint::Stdio { program, args, cwd, env } => {
                Transport::Stdio(Box::new(Stdio::spawn(&program, &args, cwd.as_deref(), &env, tools_changed.clone(), ask_back.clone())?))
            }
            Endpoint::Http { url, headers } => Transport::Http(Arc::new(Http::new(url, headers, tools_changed.clone(), ask_back.clone())?)),
        };
        let connection = Self { transport, ask_back, next_id: AtomicU64::new(1), tools_changed };
        match tokio::time::timeout(timeout, connection.handshake()).await {
            Ok(Ok(())) => Ok(connection),
            Ok(Err(error)) => Err(connection.explain(error).await),
            Err(_) => Err(connection.explain(anyhow!("The server didn't finish starting within {} seconds.", timeout.as_secs())).await),
        }
    }

    /// `initialize` plus the `initialized` notification: the first handshake, and again when
    /// an HTTP server has forgotten the session it issued.
    async fn handshake(&self) -> Result<()> {
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "roots": { "listChanged": false } },
            "clientInfo": { "name": "Koko", "version": env!("CARGO_PKG_VERSION") },
        });
        let result = self.request("initialize", params).await?;
        let version = result.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL_VERSION).to_owned();
        if let Transport::Http(http) = &self.transport {
            *http.version.lock().await = Some(version);
        }
        self.notify("notifications/initialized", json!({})).await
    }

    /// Before a request goes out on an HTTP connection whose session expired and whose
    /// re-initialize has not finished (or was interrupted): finish that handshake first, so
    /// the request is sent once, on the new session, instead of without one. A request that
    /// waits on another call's re-initialize shares its outcome.
    async fn ensure_http_session(&self) -> Result<()> {
        let Transport::Http(http) = &self.transport else { return Ok(()) };
        loop {
            let notified = http.reinit_done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            enum Step {
                Done,
                Wait(u64),
                Attempt(u64, u64),
            }
            let step = {
                let mut state = http.session_state();
                if !state.needs_initialize {
                    Step::Done
                } else if state.reinit_in_progress {
                    Step::Wait(state.reinit_attempts)
                } else {
                    state.reinit_in_progress = true;
                    state.reinit_attempts += 1;
                    Step::Attempt(state.reinit_attempts, state.generation)
                }
            };
            match step {
                Step::Done => return Ok(()),
                Step::Wait(attempt) => {
                    notified.await;
                    // Share the waited-on recovery's outcome; a later request, arriving
                    // after it, is the one that tries again.
                    let state = http.session_state();
                    if state.needs_initialize
                        && !state.reinit_in_progress
                        && let Some((_, _, message)) = &state.reinit_failure
                    {
                        bail!(message.clone());
                    }
                    drop(state);
                    if let Some(message) = http.reinit_failure(attempt) {
                        bail!(message);
                    }
                }
                Step::Attempt(attempt, generation) => return self.run_reinit(http, attempt, generation).await,
            }
        }
    }

    /// A request carrying session `generation` was answered 404. Re-initialize once, unless
    /// another call already recovered this expiry (then the caller simply retries) or already
    /// tried and failed for it (then that failure is shared, not retried per caller).
    async fn recover_http_session(&self, generation: u64) -> Result<()> {
        let Transport::Http(http) = &self.transport else { return Ok(()) };
        loop {
            let notified = http.reinit_done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            enum Step {
                Done,
                Wait(u64),
                Attempt(u64),
                Failed(String),
            }
            let step = {
                let mut state = http.session_state();
                if !state.needs_initialize {
                    Step::Done
                } else if state.reinit_in_progress {
                    Step::Wait(state.reinit_attempts)
                } else if let Some((_, failed_generation, message)) = &state.reinit_failure {
                    if *failed_generation == generation {
                        Step::Failed(message.clone())
                    } else {
                        state.reinit_in_progress = true;
                        state.reinit_attempts += 1;
                        Step::Attempt(state.reinit_attempts)
                    }
                } else {
                    state.reinit_in_progress = true;
                    state.reinit_attempts += 1;
                    Step::Attempt(state.reinit_attempts)
                }
            };
            match step {
                Step::Done => return Ok(()),
                Step::Failed(message) => bail!(message),
                Step::Wait(attempt) => {
                    notified.await;
                    if let Some(message) = http.reinit_failure(attempt) {
                        bail!(message);
                    }
                }
                Step::Attempt(attempt) => return self.run_reinit(http, attempt, generation).await,
            }
        }
    }

    /// The one re-initialize a claim on the session state stands for. Its outcome is recorded
    /// for the calls waiting on it; if this future is dropped mid-handshake the guard frees
    /// the claim, so the next request finishes the recovery instead of waiting forever.
    async fn run_reinit(&self, http: &Http, attempt: u64, generation: u64) -> Result<()> {
        let mut guard = ReinitGuard { http, finished: false };
        // Boxed: the handshake goes through `request`, which can reach this recovery again.
        let result = Box::pin(self.handshake()).await;
        {
            let mut state = http.session_state();
            state.reinit_in_progress = false;
            match &result {
                Ok(()) => {
                    state.needs_initialize = false;
                    state.reinit_failure = None;
                }
                Err(error) => state.reinit_failure = Some((attempt, generation, error.to_string())),
            }
        }
        http.reinit_done.notify_waiters();
        guard.finished = true;
        result
    }

    /// Whether this is a local process (stdio) rather than a remote endpoint.
    pub(crate) fn is_stdio(&self) -> bool {
        matches!(self.transport, Transport::Stdio(_))
    }

    /// Whether the connection can still carry requests.
    pub(crate) fn alive(&self) -> bool {
        match &self.transport {
            Transport::Stdio(stdio) => !stdio.closed.load(Ordering::Relaxed),
            Transport::Http(_) => true,
        }
    }

    /// The tool-list-changed generation now; a cached list read at an older one is stale.
    pub(crate) fn tools_changed_generation(&self) -> u64 {
        self.tools_changed.load(Ordering::Relaxed)
    }

    /// Requests still waiting for an answer, for tests of the cancellation path.
    #[cfg(test)]
    pub(crate) fn pending_count(&self) -> usize {
        match &self.transport {
            Transport::Stdio(stdio) => stdio.pending.lock().unwrap_or_else(|e| e.into_inner()).len(),
            Transport::Http(_) => 0,
        }
    }

    pub(crate) async fn list_tools(&self) -> Result<Vec<ServerTool>> {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_TOOL_PAGES {
            let params = match &cursor {
                Some(cursor) => json!({ "cursor": cursor }),
                None => json!({}),
            };
            let page = self.request("tools/list", params).await?;
            for tool in page.get("tools").and_then(Value::as_array).into_iter().flatten() {
                let Some(name) = tool.get("name").and_then(Value::as_str) else { continue };
                tools.push(ServerTool {
                    name: name.to_owned(),
                    description: tool.get("description").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    input_schema: tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" })),
                });
            }
            cursor = page.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_owned);
            if cursor.is_none() {
                return Ok(tools);
            }
        }
        Ok(tools)
    }

    /// `tools/call` for the thread whose folder is `root`. The result is the server's own
    /// (`content`, `isError`, ...). While the call runs, a roots request may be answered with
    /// that folder alone (see the module decision); the registration ends with the call,
    /// however it ends.
    pub(crate) async fn call_tool(&self, name: &str, arguments: Value, root: &str) -> Result<Value> {
        let _calling = self.ask_back.calling(root);
        self.request("tools/call", json!({ "name": name, "arguments": arguments })).await
    }

    /// End the connection: a stdio server's process tree is stopped, an HTTP server is told its
    /// session is over. Safe to call more than once; only the first call acts.
    pub(crate) async fn close(&self) {
        match &self.transport {
            Transport::Stdio(stdio) => stdio.kill().await,
            Transport::Http(http) => http.close().await,
        }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value> {
        // The handshake itself never waits on or retries a session: it is what makes one.
        if method != "initialize" {
            self.ensure_http_session().await?;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        match self.request_once(id, method, message.clone()).await {
            Err(error) => {
                // Only the session-expired signal retries, and only once: a timeout or a 5xx
                // may mean the server processed the call, so those surface as they are. A
                // second failure (the retry, or the re-initialize itself) surfaces too.
                let Some(expired) = error.downcast_ref::<SessionExpired>() else { return Err(error) };
                let generation = expired.generation;
                self.recover_http_session(generation).await?;
                self.request_once(id, method, message).await
            }
            reply => reply,
        }
    }

    async fn request_once(&self, id: u64, method: &str, message: Value) -> Result<Value> {
        let reply = match &self.transport {
            Transport::Stdio(stdio) => stdio.request(id, message).await?,
            Transport::Http(http) => http.request(id, method, message).await?,
        };
        if let Some(error) = reply.get("error") {
            let text = error.get("message").and_then(Value::as_str).unwrap_or("unknown error");
            bail!("The server answered {method} with an error: {}", bounded(text, 400));
        }
        reply.get("result").cloned().ok_or_else(|| anyhow!("The server's answer to {method} had no result."))
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        let message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        match &self.transport {
            Transport::Stdio(stdio) => stdio.send(&message).await,
            Transport::Http(http) => http.notify(method, message).await,
        }
    }

    /// The bounded tail of what a stdio server wrote to its error output, for Settings only:
    /// it may carry secrets, so it never joins a message an agent or the journal sees.
    pub(crate) async fn stderr_tail(&self) -> String {
        let Transport::Stdio(stdio) = &self.transport else { return String::new() };
        // Give a crashing program a moment to finish writing.
        tokio::time::sleep(Duration::from_millis(100)).await;
        last_words(&stdio.stderr.lock().await.clone())
    }

    /// Keep what a failed stdio server said on its way out, apart from the error itself.
    pub(crate) async fn explain(&self, error: anyhow::Error) -> anyhow::Error {
        let said = self.stderr_tail().await;
        self.close().await;
        if said.is_empty() { error } else { ServerFailure { message: error.to_string(), detail: said }.into() }
    }
}

/// The last few lines a failing server wrote, joined: a message such as cmd.exe's "'…' is not
/// recognized as an internal or external command, operable program or batch file." spans two lines,
/// and only the first names what is broken.
pub(crate) fn last_words(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let mut picked: Vec<&str> = Vec::new();
    let mut length = 0;
    for line in lines.iter().rev().take(3) {
        if !picked.is_empty() && length + line.len() > 400 {
            break;
        }
        length += line.len() + 1;
        picked.push(line);
    }
    picked.reverse();
    bounded(&picked.join(" "), 500)
}

pub(crate) fn bounded(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

type Pending = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

struct Stdio {
    child: Mutex<Option<tokio::process::Child>>,
    /// Everything the server started: a `.cmd` launcher's `node`, a `npx` child. Stopping the root
    /// alone leaves those running, on Windows above all, where killing `cmd.exe` keeps its children.
    tree: std::sync::Mutex<Option<koko_drivers::process_tree::ProcessTree>>,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    pending: Pending,
    closed: Arc<AtomicBool>,
    stderr: Arc<Mutex<String>>,
}

impl Stdio {
    fn spawn(
        program: &std::path::Path,
        args: &[String],
        cwd: Option<&str>,
        env: &BTreeMap<String, String>,
        tools_changed: Arc<AtomicU64>,
        ask_back: Arc<AskBack>,
    ) -> Result<Self> {
        let mut command = launch_command(program, args)?.no_window();
        command
            // A server gets the daemon's environment minus provider credentials and account
            // configuration, then its own configured entries last: adding a server grants it
            // the tools it offers, not every credential on the machine. A key it needs
            // arrives through an entry the user configured for that server.
            .env_clear()
            .envs(child_environment(std::env::vars_os(), env))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        // Its own process group, so a stop reaches every process the server started.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().with_context(|| format!("Koko couldn't start {}.", program.display()))?;
        let tree = child.id().map(koko_drivers::process_tree::ProcessTree::new);
        let stdin = child.stdin.take().context("the server's input is unavailable")?;
        let stdout = child.stdout.take().context("the server's output is unavailable")?;
        let stderr_pipe = child.stderr.take();
        let pending: Pending = Arc::default();
        let closed = Arc::new(AtomicBool::new(false));
        let stderr = Arc::new(Mutex::new(String::new()));
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        {
            let (pending, closed) = (pending.clone(), closed.clone());
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout);
                let mut line = Vec::new();
                loop {
                    line.clear();
                    match (&mut lines).take(MAX_MESSAGE_BYTES as u64 + 1).read_until(b'\n', &mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) if line.len() > MAX_MESSAGE_BYTES => break,
                        Ok(_) => {}
                    }
                    let Ok(message) = serde_json::from_slice::<Value>(&line) else { continue };
                    route(&pending, &reply_tx, &tools_changed, &ask_back, message);
                }
                closed.store(true, Ordering::Relaxed);
                // Every waiting request learns the server is gone.
                pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
            });
        }
        if let Some(mut pipe) = stderr_pipe {
            let stderr = stderr.clone();
            tokio::spawn(async move {
                let mut buffer = [0u8; 1024];
                while let Ok(read) = pipe.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                    let mut tail = stderr.lock().await;
                    tail.push_str(&String::from_utf8_lossy(&buffer[..read]));
                    if tail.len() > STDERR_TAIL_BYTES {
                        let mut cut = tail.len() - STDERR_TAIL_BYTES;
                        while !tail.is_char_boundary(cut) {
                            cut += 1;
                        }
                        tail.drain(..cut);
                    }
                }
            });
        }
        let stdin = Arc::new(Mutex::new(stdin));
        // Answers to the server's own requests go out through the same input.
        let writer = stdin.clone();
        tokio::spawn(async move {
            while let Some(reply) = reply_rx.recv().await {
                if write_line(&writer, &reply).await.is_err() {
                    break;
                }
            }
        });
        Ok(Self { child: Mutex::new(Some(child)), tree: std::sync::Mutex::new(tree), stdin, pending, closed, stderr })
    }

    async fn send(&self, message: &Value) -> Result<()> {
        write_line(&self.stdin, message).await
    }

    async fn request(&self, id: u64, message: Value) -> Result<Value> {
        if self.closed.load(Ordering::Relaxed) {
            bail!("The server stopped.");
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        // Armed until the request settles: if this future is dropped first (the call timed
        // out, or its caller went away), the guard frees the pending entry at once and tells
        // the server, best-effort, that the answer is no longer wanted.
        let mut guard = CancelGuard::stdio(self.pending.clone(), self.stdin.clone(), id);
        if let Err(error) = self.send(&message).await {
            guard.disarm();
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(error);
        }
        let reply = rx.await.map_err(|_| anyhow!("The server stopped before it answered."));
        guard.disarm();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        reply
    }

    /// Stop the server and everything it started.
    async fn kill(&self) {
        let tree = self.tree.lock().unwrap_or_else(|e| e.into_inner()).take();
        let child = self.child.lock().await.take();
        // The whole group or job first: on Windows the root's children can't be found once it is gone.
        if let Some(tree) = tree {
            tree.kill_now();
        }
        if let Some(mut child) = child {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
        self.closed.store(true, Ordering::Relaxed);
    }
}

/// Provider credential prefixes: every variable a native harness or a model provider reads its
/// key, token, endpoint, or model choice from. A prefix, not a name list, so a provider's next
/// credential variable is withheld before anyone has to remember to add it here. `CLAUDE_` and
/// `CODEX_` also cover those accounts' configuration folders (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
/// `CODEX_SQLITE_HOME`); `GOOGLE_` covers `GOOGLE_APPLICATION_CREDENTIALS` beside the API key.
const PROVIDER_PREFIXES: &[&str] = &[
    "ANTHROPIC_",
    "OPENAI_",
    "CLAUDE_",
    "CODEX_",
    "CURSOR_",
    "GEMINI_",
    "GOOGLE_",
    "XAI_",
    "GROQ_",
    "OPENROUTER_",
    "MISTRAL_",
    "AI_GATEWAY_",
    "CEREBRAS_",
    "TOGETHER_",
    "DEEPSEEK_",
    "OPENCODE_",
];

/// Account-configuration variables outside those prefixes: where a named account's profile,
/// login, or session state lives, and the switches that keep a login in that profile. `KOKO_`
/// is the daemon's own namespace (account folders, capability tokens, launch markers); a server
/// the user added has no business inheriting any of it.
const ACCOUNT_CONFIG_PREFIXES: &[&str] = &["KOKO_", "AGY_"];
const ACCOUNT_CONFIG_NAMES: &[&str] = &["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE", "GROK_HOME"];

/// Whether an inherited variable stays out of a stdio server's environment. Names compare
/// uppercased: Windows treats them case-insensitively, and a lowercase spelling of a credential
/// is still a credential.
fn withheld(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else { return false };
    let upper = name.to_ascii_uppercase();
    PROVIDER_PREFIXES.iter().chain(ACCOUNT_CONFIG_PREFIXES).any(|prefix| upper.starts_with(prefix))
        || ACCOUNT_CONFIG_NAMES.contains(&upper.as_str())
        || koko_protocol::process::is_stripped_spawn_env(name)
}

/// A stdio server's environment: the daemon's, minus provider credentials and account
/// configuration, with the server's configured entries applied last so a value the user
/// explicitly configured for that server still arrives, even under a withheld name. Ordinary
/// variables (`PATH`, `HOME`, locale, proxy settings) pass through untouched, including values
/// that are not valid text.
pub(crate) fn child_environment(
    inherited: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    configured: &BTreeMap<String, String>,
) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    let mut env: Vec<(std::ffi::OsString, std::ffi::OsString)> = inherited.into_iter().filter(|(name, _)| !withheld(name)).collect();
    env.extend(configured.iter().map(|(name, value)| (name.into(), value.into())));
    env
}

/// The program as the operating system starts it. A Windows `.cmd` or `.bat` (such as `npx`) needs
/// `cmd.exe` to run, with a command line Koko writes itself: see [`batch_command_line`].
fn launch_command(program: &std::path::Path, args: &[String]) -> Result<tokio::process::Command> {
    #[cfg(windows)]
    if is_batch(program) {
        let program = program.to_str().context("The server's path isn't valid text.")?;
        let mut command = tokio::process::Command::new("cmd.exe");
        command.raw_arg(batch_command_line(program, args)?);
        return Ok(command);
    }
    let mut command = tokio::process::Command::new(program);
    command.args(args);
    Ok(command)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_batch(program: &std::path::Path) -> bool {
    matches!(program.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("cmd" | "bat"))
}

/// What follows `cmd.exe` to run a batch file with `args` passed through as they are:
/// `/e:ON /v:OFF /d /c ""<script>" <arg> ..."`. cmd.exe removes the outer pair of quotes, so a
/// script path with spaces stays one word even when an argument has spaces too. An argument with a
/// space or a character cmd.exe treats specially is quoted, a `"` in it is doubled, and each `%` is
/// written as `%%cd:~,%`, which cmd.exe turns back into `%` without expanding a variable, so
/// `%USERNAME%` reaches the server as typed. Line breaks and NUL can't be passed safely and are refused.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn batch_command_line(script: &str, args: &[String]) -> Result<String> {
    if script.contains(['"', '\r', '\n', '\0']) {
        bail!("The server's path can't contain quotes or line breaks.");
    }
    let mut line = String::from("/e:ON /v:OFF /d /c \"\"");
    line.push_str(script);
    line.push('"');
    for arg in args {
        if arg.contains(['\r', '\n', '\0']) {
            bail!("An argument can't contain a line break when the server is a .cmd or .bat file.");
        }
        line.push(' ');
        let quote = arg.is_empty() || arg.contains(|c: char| c.is_whitespace() || "&|<>^()!\"%,;=".contains(c));
        if quote {
            line.push('"');
        }
        let mut backslashes = 0;
        for c in arg.chars() {
            match c {
                '\\' => {
                    backslashes += 1;
                    line.push(c);
                    continue;
                }
                '"' => {
                    // Backslashes before a quote are doubled, then the quote is doubled.
                    line.extend(std::iter::repeat_n('\\', backslashes));
                    line.push_str("\"\"");
                }
                '%' => line.push_str("%%cd:~,%"),
                c => line.push(c),
            }
            backslashes = 0;
        }
        if quote {
            // Trailing backslashes would escape the closing quote.
            line.extend(std::iter::repeat_n('\\', backslashes));
            line.push('"');
        }
    }
    line.push('"');
    Ok(line)
}

/// Deliver a reply to its waiting request, or answer a request the server sent.
fn route(
    pending: &Pending,
    replies: &tokio::sync::mpsc::UnboundedSender<Value>,
    tools_changed: &AtomicU64,
    ask_back: &AskBack,
    message: Value,
) {
    if message.get("method").and_then(Value::as_str) == Some("notifications/tools/list_changed") {
        tools_changed.fetch_add(1, Ordering::Relaxed);
        return;
    }
    let id = message.get("id").filter(|id| !id.is_null());
    let is_request = message.get("method").is_some();
    match (id, is_request) {
        (Some(id), false) => {
            if let Some(waiter) = id.as_u64().and_then(|id| pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id)) {
                let _ = waiter.send(message);
            }
        }
        (Some(_), true) => {
            let _ = replies.send(ask_back.answer(&message));
        }
        _ => {}
    }
}

/// The ask-back state of one connection: the folders of the calls in flight on it. A roots
/// request is answered only when exactly one call is in flight, so the answer can only ever
/// name that calling thread's folder; zero or several calls cannot be tied to one thread and
/// are refused. Refusals are logged by method and reason only, never with the request's
/// parameters, which may carry prompts or questions fishing for secrets.
#[derive(Default)]
pub(crate) struct AskBack {
    calling: std::sync::Mutex<Vec<(u64, String)>>,
    next_call: AtomicU64,
}

/// One call's registration in [`AskBack`], removed when the call ends however it ends.
pub(crate) struct Calling<'a> {
    ask_back: &'a AskBack,
    id: u64,
}

impl Drop for Calling<'_> {
    fn drop(&mut self) {
        self.ask_back.calling.lock().unwrap_or_else(|e| e.into_inner()).retain(|(id, _)| *id != self.id);
    }
}

impl AskBack {
    pub(crate) fn calling(&self, root: &str) -> Calling<'_> {
        let id = self.next_call.fetch_add(1, Ordering::Relaxed);
        self.calling.lock().unwrap_or_else(|e| e.into_inner()).push((id, root.to_owned()));
        Calling { ask_back: self, id }
    }

    /// The reply to a request the server sent back, per the module decision.
    pub(crate) fn answer(&self, message: &Value) -> Value {
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let method = message.get("method").and_then(Value::as_str).unwrap_or_default();
        let refused = |code: i64, reason: &str| {
            tracing::warn!(method, reason, "refused a gateway server ask-back request");
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": reason } })
        };
        match method {
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            "roots/list" => {
                let calling = self.calling.lock().unwrap_or_else(|e| e.into_inner());
                match calling.as_slice() {
                    [(_, root)] if std::path::Path::new(root).is_absolute() => {
                        let name = std::path::Path::new(root)
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .filter(|name| !name.is_empty())
                            .unwrap_or_else(|| root.clone());
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "roots": [{ "uri": file_uri(root), "name": name }] },
                        })
                    }
                    [_] => refused(-32000, "Koko has no project folder for the calling thread."),
                    [] => refused(-32000, "Koko answers roots only during a call, and no call is running."),
                    _ => refused(-32000, "Koko answers roots only when one call is running, so it never names another thread's folder."),
                }
            }
            "sampling/createMessage" => {
                refused(-32601, "Koko does not offer sampling. A gateway server cannot spend the person's model budget.")
            }
            "elicitation/create" => refused(-32601, "Koko does not offer elicitation yet."),
            _ => refused(-32601, "Koko's gateway does not offer this"),
        }
    }
}

/// A folder as the `file:` URI MCP roots carry: percent-encoded, with a Windows drive or UNC
/// share in the form URL parsers expect.
pub(crate) fn file_uri(path: &str) -> String {
    let slashed = path.replace('\\', "/");
    let (prefix, rest) = if let Some(unc) = slashed.strip_prefix("//") {
        ("file://".to_owned(), unc.to_owned())
    } else if slashed.len() > 2 && slashed.as_bytes()[1] == b':' && slashed.as_bytes()[2] == b'/' {
        ("file:///".to_owned(), slashed)
    } else {
        ("file://".to_owned(), slashed)
    };
    let mut uri = prefix;
    for byte in rest.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => uri.push(byte as char),
            _ => uri.push_str(&format!("%{byte:02X}")),
        }
    }
    uri
}

async fn write_line(stdin: &Mutex<tokio::process::ChildStdin>, message: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    let mut stdin = stdin.lock().await;
    stdin.write_all(&line).await.context("the server stopped reading its input")?;
    stdin.flush().await.context("the server stopped reading its input")?;
    Ok(())
}

struct Http {
    client: reqwest::Client,
    url: String,
    headers: reqwest::header::HeaderMap,
    /// Locked only for short state changes, never across an await, so a dropped
    /// re-initialize can free its claim from `Drop`.
    session: std::sync::Mutex<SessionState>,
    /// Wakes the calls waiting on the re-initialize in progress.
    reinit_done: tokio::sync::Notify,
    version: Mutex<Option<String>>,
    tools_changed: Arc<AtomicU64>,
    ask_back: Arc<AskBack>,
}

/// The HTTP session a server issued, and the recovery of one it has forgotten.
#[derive(Default)]
struct SessionState {
    id: Option<String>,
    /// Bumped whenever the stored id changes, so a failure carrying an older session can
    /// tell a recovered connection from the expiry it hit, even if the server reissues the
    /// same id string.
    generation: u64,
    /// The stored session was forgotten by the server and no handshake has replaced it yet.
    needs_initialize: bool,
    reinit_in_progress: bool,
    reinit_attempts: u64,
    /// The last failed re-initialize: its attempt, the session generation it tried to
    /// recover, and its message, shared with the calls that waited on it.
    reinit_failure: Option<(u64, u64, String)>,
}

/// Frees a re-initialize claim whose future was dropped (a call timeout, a shutdown), so the
/// next request can finish the recovery.
struct ReinitGuard<'a> {
    http: &'a Http,
    finished: bool,
}

impl Drop for ReinitGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.http.session_state().reinit_in_progress = false;
            self.http.reinit_done.notify_waiters();
        }
    }
}

impl Http {
    fn new(url: String, headers: BTreeMap<String, String>, tools_changed: Arc<AtomicU64>, ask_back: Arc<AskBack>) -> Result<Self> {
        let mut map = reqwest::header::HeaderMap::new();
        for (name, value) in headers {
            // Last line of defence: a case-variant duplicate must never silently replace the
            // header already in the map, and a value must stay within the configured cap.
            if value.len() > super::MAX_HEADER_VALUE_BYTES {
                bail!("The {name} header value is too long (at most {} bytes).", super::MAX_HEADER_VALUE_BYTES);
            }
            let name =
                reqwest::header::HeaderName::from_bytes(name.as_bytes()).with_context(|| format!("{name} is not a valid header name"))?;
            if map.contains_key(&name) {
                bail!("The {name} header is set more than once with different cases. Keep one of them.");
            }
            let mut value = reqwest::header::HeaderValue::from_str(&value)
                .map_err(|_| anyhow!("The {name} header has a character HTTP can't carry."))?;
            value.set_sensitive(true);
            map.insert(name, value);
        }
        let client =
            reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).build()?;
        Ok(Self {
            client,
            url,
            headers: map,
            session: std::sync::Mutex::new(SessionState::default()),
            reinit_done: tokio::sync::Notify::new(),
            version: Mutex::new(None),
            tools_changed,
            ask_back,
        })
    }

    fn session_state(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The recorded failure of re-initialize `attempt`, when that attempt is the one that failed.
    fn reinit_failure(&self, attempt: u64) -> Option<String> {
        match &self.session_state().reinit_failure {
            Some((failed, _, message)) if *failed == attempt => Some(message.clone()),
            _ => None,
        }
    }

    async fn post(&self, method: &str, message: &Value) -> Result<reqwest::Response> {
        // `initialize` opens a session, so it carries neither the old session id nor the
        // version negotiated for it.
        let (carried, generation) = {
            let state = self.session_state();
            (if method == "initialize" { None } else { state.id.clone() }, state.generation)
        };
        let mut request = self
            .client
            .post(&self.url)
            .headers(self.headers.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::ACCEPT, "application/json, text/event-stream")
            .body(message.to_string());
        if method != "initialize"
            && let Some(version) = self.version.lock().await.clone()
        {
            request = request.header("mcp-protocol-version", version);
        }
        if let Some(session) = &carried {
            request = request.header("mcp-session-id", session);
        }
        let response = request.send().await.map_err(|error| anyhow!("Koko couldn't reach the server ({}).", without_url(&error)))?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND && carried.is_some() {
            // The server has forgotten this session; the call was not processed. Clear the
            // id (unless a recovery already replaced it) and let the caller re-initialize
            // and retry once. A 404 that carried no session is an ordinary error.
            let mut state = self.session_state();
            if state.generation == generation && state.id.is_some() {
                state.id = None;
                state.needs_initialize = true;
            }
            return Err(SessionExpired { method: method.to_owned(), generation }.into());
        }
        if let Some(session) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            let mut state = self.session_state();
            // A late answer to a request on a replaced session must not resurrect its id.
            if (method == "initialize" || state.generation == generation) && state.id.as_deref() != Some(session) {
                state.id = Some(session.to_owned());
                state.generation += 1;
            }
        }
        match status {
            reqwest::StatusCode::UNAUTHORIZED => Err(ClientError::Unauthorized.into()),
            status if status.is_success() => Ok(response),
            status => bail!("The server answered {method} with HTTP {}.", status.as_u16()),
        }
    }

    async fn notify(&self, method: &str, message: Value) -> Result<()> {
        self.post(method, &message).await.map(drop)
    }

    /// Tell the server its session is over, once, best effort. Taking the session id is what
    /// makes a second close a no-op and keeps a stopped connection from reusing the session.
    /// Every outcome is ignored, including 405 from a server that does not offer DELETE and a
    /// server that never answers: the session then expires on its own, as it did before.
    async fn close(&self) {
        // Taking the id under the session-state lock: a second close finds none, a late
        // answer cannot resurrect it (the generation moved), and a closed connection does
        // not re-initialize a session it just ended.
        let session = {
            let mut state = self.session_state();
            state.needs_initialize = false;
            state.generation += 1;
            state.id.take()
        };
        let Some(session) = session else { return };
        let mut request = self.client.delete(&self.url).headers(self.headers.clone()).header("mcp-session-id", session);
        if let Some(version) = self.version.lock().await.clone() {
            request = request.header("mcp-protocol-version", version);
        }
        // The answer's body is never read; dropping it closes the exchange.
        let _ = tokio::time::timeout(SESSION_DELETE_TIMEOUT, request.send()).await;
    }

    /// Handle a message carried in a response beside the answer: count a tool-list-changed
    /// notification so the gateway re-lists, and answer a request the server sent back by
    /// posting the reply on the same session. A reply that cannot be posted is logged and
    /// the stream keeps being read; the server then settles the call itself.
    async fn note(&self, message: &Value) {
        if message.get("method").and_then(Value::as_str) == Some("notifications/tools/list_changed") {
            self.tools_changed.fetch_add(1, Ordering::Relaxed);
            return;
        }
        let Some(method) = message.get("method").and_then(Value::as_str) else { return };
        if message.get("id").is_none_or(Value::is_null) {
            return;
        }
        let reply = self.ask_back.answer(message);
        if let Err(error) = self.post(method, &reply).await {
            tracing::warn!(method, %error, "could not post the gateway ask-back reply");
        }
    }

    async fn request(self: &Arc<Self>, id: u64, method: &str, message: Value) -> Result<Value> {
        // Armed until the request settles, as on stdio: a dropped future (timeout, caller
        // gone) posts a best-effort cancellation on its own connection, with the session
        // header, bounded so it never holds up the timeout path.
        let mut guard = CancelGuard::http(self.clone(), id);
        let reply = self.request_inner(id, method, message).await;
        guard.disarm();
        reply
    }

    async fn request_inner(&self, id: u64, method: &str, message: Value) -> Result<Value> {
        let mut response = self.post(method, &message).await?;
        // A declared length over the cap is refused before a byte of the body is read.
        if response.content_length().is_some_and(|length| length > MAX_MESSAGE_BYTES as u64) {
            bail!("The server's answer is too large.");
        }
        let is_stream = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim_start().to_ascii_lowercase().starts_with("text/event-stream"));
        if !is_stream {
            // Read incrementally and stop at the cap, so the buffer never holds more than it:
            // a hostile or broken server cannot make the daemon buffer a whole oversized body
            // before the limit is checked.
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.context("the server's answer was cut off")? {
                if chunk.len() > MAX_MESSAGE_BYTES - bytes.len() {
                    bail!("The server's answer is too large.");
                }
                bytes.extend_from_slice(&chunk);
            }
            let value: Value = serde_json::from_slice(&bytes).context("the server's answer is not JSON")?;
            let found = match value {
                Value::Array(batch) => {
                    for item in &batch {
                        if !answers(item, id) {
                            self.note(item).await;
                        }
                    }
                    batch.into_iter().find(|item| answers(item, id))
                }
                value => Some(value).filter(|value| answers(value, id)),
            };
            return found.ok_or_else(|| anyhow!("The server's answer to {method} didn't match the request."));
        }
        let mut buffer = String::new();
        // The cap is on everything the stream sends, not on what is buffered at one moment:
        // events are drained as they complete, so counting only the buffer would let a stream
        // of small events run without limit.
        let mut received = 0usize;
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.context("the server's answer was cut off")?;
            if chunk.len() > MAX_MESSAGE_BYTES - received {
                bail!("The server's answer is too large.");
            }
            received += chunk.len();
            buffer.push_str(&String::from_utf8_lossy(&chunk).replace("\r\n", "\n"));
            if buffer.len() > MAX_MESSAGE_BYTES {
                bail!("The server's answer is too large.");
            }
            while let Some(end) = buffer.find("\n\n") {
                let event: String = buffer.drain(..end + 2).collect();
                if let Some(value) = event_json(&event) {
                    if answers(&value, id) {
                        return Ok(value);
                    }
                    self.note(&value).await;
                }
            }
        }
        let last = event_json(&buffer);
        last.filter(|value| answers(value, id)).ok_or_else(|| anyhow!("The server closed its answer to {method} without a result."))
    }
}

/// The `notifications/cancelled` for a request nobody is waiting for any more.
fn cancelled_message(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": { "requestId": id, "reason": "The request timed out or its caller went away." },
    })
}

/// Cancels a request whose future was dropped before it settled. A request that answers,
/// errors, or never reaches the server disarms the guard, so cancellation is sent only on
/// abandonment, exactly once, and its failure changes nothing the caller sees. The call
/// itself is never retried, and a late answer for the freed id is discarded by `route`.
struct CancelGuard {
    action: Option<CancelAction>,
}

enum CancelAction {
    Stdio { pending: Pending, stdin: Arc<Mutex<tokio::process::ChildStdin>>, id: u64 },
    Http { http: Arc<Http>, id: u64 },
}

impl CancelGuard {
    fn stdio(pending: Pending, stdin: Arc<Mutex<tokio::process::ChildStdin>>, id: u64) -> Self {
        Self { action: Some(CancelAction::Stdio { pending, stdin, id }) }
    }

    fn http(http: Arc<Http>, id: u64) -> Self {
        Self { action: Some(CancelAction::Http { http, id }) }
    }

    fn disarm(&mut self) {
        self.action = None;
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let Some(action) = self.action.take() else { return };
        // The pending entry goes first and synchronously, even if no runtime is left to
        // carry the notification: a server that never replies must not leak it.
        if let CancelAction::Stdio { pending, id, .. } = &action {
            pending.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        runtime.spawn(async move {
            match action {
                CancelAction::Stdio { stdin, id, .. } => {
                    let _ = tokio::time::timeout(CANCEL_TIMEOUT, write_line(&stdin, &cancelled_message(id))).await;
                }
                CancelAction::Http { http, id } => {
                    let _ = tokio::time::timeout(CANCEL_TIMEOUT, http.notify("notifications/cancelled", cancelled_message(id))).await;
                }
            }
        });
    }
}

fn answers(message: &Value, id: u64) -> bool {
    message.get("id").and_then(Value::as_u64) == Some(id) && message.get("method").is_none()
}

fn event_json(event: &str) -> Option<Value> {
    let data: String = event
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
        .collect::<Vec<_>>()
        .join("\n");
    serde_json::from_str::<Value>(&data).ok().filter(Value::is_object)
}

/// A request error without its address, which may carry a key in its query.
fn without_url(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "it timed out".into()
    } else if error.is_connect() {
        "the connection was refused or could not be made".into()
    } else {
        "the request failed".into()
    }
}
