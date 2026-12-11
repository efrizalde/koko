//! Server-owned pseudo-terminals. Output is retained in a bounded scrollback
//! and fanned out to subscribed connections as `terminal.output` notifications.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::bounded_broadcast as broadcast;
use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use koko_protocol::methods::TerminalInfo;
use koko_protocol::*;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use uuid::Uuid;

/// Scrollback kept per terminal for late subscribers: at most this many
/// lines and this many bytes, whichever bound is reached first.
const SCROLLBACK_MAX_LINES: usize = 5_000;
const SCROLLBACK_MAX_BYTES: usize = 8 * 1024 * 1024;
/// Cap on scrollback retained across every terminal, so many terminals
/// cannot grow daemon memory without bound. Exited terminals give up
/// their scrollback first, then the least recently active ones.
const SCROLLBACK_TOTAL_MAX_BYTES: usize = 64 * 1024 * 1024;

/// Environment variable naming the shell executable for new terminals
/// (a name resolved on PATH or a full path; arguments are not accepted).
const SHELL_ENV: &str = "KOKO_TERMINAL_SHELL";

/// One terminal's retained output, trimmed at line boundaries so a replay
/// always starts at the beginning of a line.
#[derive(Default)]
struct Scrollback {
    bytes: VecDeque<u8>,
    /// Newline bytes currently retained. The visible line count adds one
    /// for a trailing partial line.
    newlines: usize,
}

impl Scrollback {
    fn len(&self) -> usize {
        self.bytes.len()
    }

    fn lines(&self) -> usize {
        self.newlines + usize::from(self.bytes.back().is_some_and(|b| *b != b'\n'))
    }

    fn push(&mut self, chunk: &[u8]) {
        self.newlines += chunk.iter().filter(|b| **b == b'\n').count();
        self.bytes.extend(chunk.iter().copied());
        while self.lines() > SCROLLBACK_MAX_LINES || self.len() > SCROLLBACK_MAX_BYTES {
            if !self.drop_first_line() {
                // One line longer than the byte budget: keep its tail.
                let excess = self.len() - SCROLLBACK_MAX_BYTES;
                self.bytes.drain(..excess);
                break;
            }
        }
    }

    /// Drop the first line, newline included. False when no complete line
    /// is retained.
    fn drop_first_line(&mut self) -> bool {
        let Some(index) = self.bytes.iter().position(|b| *b == b'\n') else { return false };
        self.bytes.drain(..=index);
        self.newlines -= 1;
        true
    }

    /// Trim to at most `max` bytes, dropping whole lines from the front.
    /// A single remaining line longer than `max` keeps its tail; `max` of
    /// zero clears everything.
    fn trim_to(&mut self, max: usize) {
        while self.len() > max {
            if !self.drop_first_line() {
                let excess = self.len() - max;
                self.bytes.drain(..excess);
                break;
            }
        }
    }

    fn snapshot(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
    }
}

/// The shared scrollback budget across terminals. Reader threads call
/// `enforce` after growing their terminal; enforcement trims other
/// terminals (exited first, then least recently active) until the total
/// fits, so the terminal producing output keeps its fresh tail.
struct ScrollbackBudget {
    total_max: usize,
    terminals: Mutex<HashMap<TerminalId, std::sync::Weak<Terminal>>>,
}

impl ScrollbackBudget {
    fn new(total_max: usize) -> Self {
        Self { total_max, terminals: Mutex::new(HashMap::new()) }
    }

    fn register(&self, terminal: &Arc<Terminal>) {
        self.terminals.lock().unwrap().insert(terminal.info().id, Arc::downgrade(terminal));
    }

    fn unregister(&self, id: TerminalId) {
        self.terminals.lock().unwrap().remove(&id);
    }

    fn live(&self) -> Vec<Arc<Terminal>> {
        let mut map = self.terminals.lock().unwrap();
        map.retain(|_, weak| weak.strong_count() > 0);
        map.values().filter_map(std::sync::Weak::upgrade).collect()
    }

    fn total_bytes(&self) -> usize {
        self.live().iter().map(|t| t.scrollback_len()).sum()
    }

    fn enforce(&self, producer: &Terminal) {
        let terminals = self.live();
        let mut total: usize = terminals.iter().map(|t| t.scrollback_len()).sum();
        if total <= self.total_max {
            return;
        }
        let producer_id = producer.info().id;
        let mut victims: Vec<&Arc<Terminal>> = terminals.iter().filter(|t| t.info().id != producer_id).collect();
        // Exited terminals first (oldest exit first), then the least
        // recently active live ones.
        victims.sort_by_key(|t| {
            let exited = *t.exited_at.lock().unwrap();
            (exited.is_none(), exited, t.last_activity())
        });
        for victim in victims {
            if total <= self.total_max {
                break;
            }
            let len = victim.scrollback_len();
            if len == 0 {
                continue;
            }
            let excess = total - self.total_max;
            victim.trim_scrollback_to(len.saturating_sub(excess));
            total -= len - victim.scrollback_len();
        }
    }
}

/// How long an exited terminal stays listed so clients can read its exit.
pub const EXITED_RETENTION: Duration = Duration::from_secs(600);

pub enum TerminalEvent {
    Output(Vec<u8>),
    Exited(Option<i32>),
}

impl broadcast::RetainedSize for Arc<TerminalEvent> {
    fn retained_size(&self) -> usize {
        std::mem::size_of::<TerminalEvent>()
            + match self.as_ref() {
                TerminalEvent::Output(bytes) => bytes.capacity(),
                TerminalEvent::Exited(_) => 0,
            }
    }
}

pub struct Terminal {
    command: Option<Vec<String>>,
    pub info: Mutex<TerminalInfo>,
    /// Taken (closed) once the process has exited and its output is drained.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    scrollback: Mutex<Scrollback>,
    budget: Arc<ScrollbackBudget>,
    pub events: broadcast::Sender<Arc<TerminalEvent>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    /// Last input, output, or subscription. Idle release counts from here.
    last_activity: Mutex<Instant>,
    /// When the process ended; the record is purged after `EXITED_RETENTION`.
    exited_at: Mutex<Option<Instant>>,
    /// Set by the first `finish`, so the reader and the exit watcher record one exit.
    finished: AtomicBool,
}

/// One pseudo-terminal the daemon closed because nothing was using it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalRelease {
    pub id: TerminalId,
    pub thread_id: Option<ThreadId>,
}

#[derive(Clone)]
pub struct TerminalManager {
    terminals: Arc<Mutex<HashMap<TerminalId, Arc<Terminal>>>>,
    issued_ids: Arc<Mutex<HashSet<TerminalId>>>,
    create_lock: Arc<Mutex<()>>,
    budget: Arc<ScrollbackBudget>,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::with_budget_cap(SCROLLBACK_TOTAL_MAX_BYTES)
    }
}

impl TerminalManager {
    fn with_budget_cap(total_max: usize) -> Self {
        Self {
            terminals: Arc::new(Mutex::new(HashMap::new())),
            issued_ids: Arc::new(Mutex::new(HashSet::new())),
            create_lock: Arc::new(Mutex::new(())),
            budget: Arc::new(ScrollbackBudget::new(total_max)),
        }
    }

    /// Bytes of terminal scrollback retained in memory, for storage stats.
    pub fn scrollback_bytes(&self) -> u64 {
        self.budget.total_bytes() as u64
    }
}

impl TerminalManager {
    pub fn create(
        &self,
        requested_id: Option<TerminalId>,
        thread_id: Option<ThreadId>,
        cwd: String,
        cols: u16,
        rows: u16,
        command: Option<Vec<String>>,
    ) -> Result<Arc<Terminal>> {
        self.create_with_env(requested_id, thread_id, cwd, cols, rows, command, &Default::default())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_with_env(
        &self,
        requested_id: Option<TerminalId>,
        thread_id: Option<ThreadId>,
        cwd: String,
        cols: u16,
        rows: u16,
        command: Option<Vec<String>>,
        env: &std::collections::BTreeMap<String, String>,
    ) -> Result<Arc<Terminal>> {
        self.create_impl(requested_id, thread_id, cwd, cols, rows, command, env, std::env::var(SHELL_ENV).ok())
    }

    #[allow(clippy::too_many_arguments)]
    fn create_impl(
        &self,
        requested_id: Option<TerminalId>,
        thread_id: Option<ThreadId>,
        cwd: String,
        cols: u16,
        rows: u16,
        command: Option<Vec<String>>,
        env: &std::collections::BTreeMap<String, String>,
        shell_override: Option<String>,
    ) -> Result<Arc<Terminal>> {
        let _create = self.create_lock.lock().unwrap();
        let id = requested_id.unwrap_or_else(Uuid::now_v7);
        if let Some(existing) = self.get(id) {
            let info = existing.info();
            anyhow::ensure!(
                info.thread_id == thread_id && info.cwd == cwd && existing.command == command,
                "Terminal identity belongs to another request"
            );
            return Ok(existing);
        }
        anyhow::ensure!(!self.issued_ids.lock().unwrap().contains(&id), "This terminal has closed; open a new terminal tab");
        allow_ctrl_c();
        let pty = native_pty_system();
        let pair = pty.openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).context("openpty")?;

        // The shell override applies to shell terminals only: explicit
        // commands (agent work, setup scripts) always run as given.
        let (program, args) = match command.as_deref() {
            Some([p, rest @ ..]) => (p.clone(), rest.to_vec()),
            _ => (resolve_terminal_shell(shell_override.as_deref(), &terminal_path(env)), vec![]),
        };
        let build_cmd = |program: &str| {
            let mut cmd = CommandBuilder::new(program);
            cmd.args(&args);
            cmd.cwd(shell_cwd(&cwd));
            cmd.env_clear();
            for (key, value) in terminal_environment(env, thread_id) {
                cmd.env(key, value);
            }
            #[cfg(not(windows))]
            if command.is_none() {
                cmd.env("SHELL", program);
            }
            cmd
        };
        let (child, program) = match pair.slave.spawn_command(build_cmd(&program)) {
            Ok(child) => (child, program),
            Err(error) if command.is_none() && program != default_shell() => {
                // The chosen shell resolved but would not start: say so in
                // plain words and open the default shell instead of failing.
                let fallback = default_shell();
                tracing::warn!(
                    shell = %program,
                    %error,
                    "the shell set in {SHELL_ENV} could not start; opening the default shell {fallback} instead"
                );
                let child = pair
                    .slave
                    .spawn_command(build_cmd(&fallback))
                    .with_context(|| format!("spawn terminal command `{fallback}`; check that it exists and PATH is available"))?;
                (child, fallback)
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("spawn terminal command `{program}`; check that it exists and PATH is available"));
            }
        };
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().context("clone pty reader")?;
        let writer = pair.master.take_writer().context("pty writer")?;
        let (events, _) = broadcast::channel(4096, 2 * 1024 * 1024);

        let terminal = Arc::new(Terminal {
            command,
            info: Mutex::new(TerminalInfo {
                id,
                thread_id,
                cwd: cwd.clone(),
                cols,
                rows,
                title: program.rsplit('/').next().unwrap_or(&program).to_string(),
                alive: true,
                exit_code: None,
                created_at: Utc::now(),
            }),
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(writer),
            scrollback: Mutex::new(Scrollback::default()),
            budget: self.budget.clone(),
            events,
            child: Mutex::new(child),
            last_activity: Mutex::new(Instant::now()),
            exited_at: Mutex::new(None),
            finished: AtomicBool::new(false),
        });
        self.terminals.lock().unwrap().insert(id, terminal.clone());
        self.budget.register(&terminal);
        self.issued_ids.lock().unwrap().insert(id);

        // Blocking reader thread: the pty read has no async form.
        let t = terminal.clone();
        std::thread::Builder::new()
            .name(format!("pty-{id}"))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                #[cfg(windows)]
                let mut cursor = InitialCursorReport::default();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            #[cfg(windows)]
                            let chunk = {
                                let (chunk, answer) = cursor.push(&buf[..n]);
                                if answer {
                                    let _ = t.write(b"\x1b[1;1R");
                                }
                                chunk
                            };
                            #[cfg(not(windows))]
                            let chunk = buf[..n].to_vec();
                            t.touch();
                            {
                                let mut sb = t.scrollback.lock().unwrap();
                                sb.push(&chunk);
                                let _ = t.events.send(Arc::new(TerminalEvent::Output(chunk)));
                            }
                            t.budget.enforce(&t);
                        }
                        Err(e) => {
                            tracing::debug!(%e, "pty read ended");
                            break;
                        }
                    }
                }
                let code = t.child.lock().unwrap().wait().ok().map(|s| s.exit_code() as i32);
                // The record stays listed for `EXITED_RETENTION` so clients can
                // read the exit; the maintenance sweep purges it.
                t.finish(code);
            })
            .context("spawn pty reader thread")?;

        // Windows (ConPTY): the output pipe stays open after the shell exits until the
        // pseudoconsole is closed, so the reader never sees EOF. Watch the process itself.
        if cfg!(windows) {
            let t = terminal.clone();
            std::thread::Builder::new().name(format!("pty-wait-{id}")).spawn(move || t.watch_exit()).context("spawn pty exit watcher")?;
        }

        Ok(terminal)
    }

    pub fn get(&self, id: TerminalId) -> Option<Arc<Terminal>> {
        self.terminals.lock().unwrap().get(&id).cloned()
    }

    /// The shells of a thread's live terminals. They belong to their tab, so stopping what a thread started leaves
    /// them alone and stops only what runs inside.
    pub fn thread_shell_pids(&self, thread_id: ThreadId) -> Vec<u32> {
        let terminals: Vec<Arc<Terminal>> = self.terminals.lock().unwrap().values().cloned().collect();
        terminals
            .into_iter()
            .filter(|terminal| {
                let info = terminal.info.lock().unwrap();
                info.alive && info.thread_id == Some(thread_id)
            })
            .filter_map(|terminal| terminal.child.lock().unwrap().process_id())
            .collect()
    }

    pub fn list(&self, thread_id: Option<ThreadId>) -> Vec<TerminalInfo> {
        let map = self.terminals.lock().unwrap();
        let mut out: Vec<TerminalInfo> =
            map.values().map(|t| t.info.lock().unwrap().clone()).filter(|i| thread_id.is_none_or(|th| i.thread_id == Some(th))).collect();
        out.sort_by_key(|i| i.created_at);
        out
    }

    pub fn close(&self, id: TerminalId) -> Result<()> {
        let t = self.terminals.lock().unwrap().remove(&id).ok_or_else(|| anyhow!("terminal not found"))?;
        self.budget.unregister(id);
        let _ = t.child.lock().unwrap().kill();
        Ok(())
    }

    pub async fn shutdown(&self) {
        let all: Vec<_> = self.terminals.lock().unwrap().drain().map(|(_, t)| t).collect();
        for t in all {
            self.budget.unregister(t.info().id);
            let _ = t.child.lock().unwrap().kill();
        }
    }

    /// Number of terminals whose process is still running.
    pub fn alive(&self) -> usize {
        self.terminals.lock().unwrap().values().filter(|t| t.info.lock().unwrap().alive).count()
    }

    /// Close shells nobody is using: alive, no subscribed client, no foreground
    /// job, and no input or output for `idle_after`. A shell with a job in the
    /// foreground (a dev server, an editor, a long build) is never touched.
    /// `None` disables the sweep.
    pub fn release_idle(&self, idle_after: Option<Duration>) -> Vec<TerminalRelease> {
        let Some(idle_after) = idle_after else { return Vec::new() };
        let now = Instant::now();
        let candidates: Vec<Arc<Terminal>> = self.terminals.lock().unwrap().values().cloned().collect();
        let mut released = Vec::new();
        for terminal in candidates {
            let info = terminal.info();
            if !info.alive
                || terminal.events.receiver_count() > 0
                || now.saturating_duration_since(terminal.last_activity()) < idle_after
                || terminal.foreground_is_shell() == Some(false)
            {
                continue;
            }
            if self.close(info.id).is_ok() {
                tracing::info!(terminal = %info.id, thread = ?info.thread_id, "closed idle terminal");
                released.push(TerminalRelease { id: info.id, thread_id: info.thread_id });
            }
        }
        released
    }

    /// Drop records of terminals that exited more than `retain` ago.
    pub fn purge_exited(&self, retain: Duration) -> usize {
        let now = Instant::now();
        let mut map = self.terminals.lock().unwrap();
        let before = map.len();
        map.retain(|_, t| !t.exited_at.lock().unwrap().is_some_and(|at| now.saturating_duration_since(at) >= retain));
        let purged = before - map.len();
        drop(map);
        if purged > 0 {
            // The budget registry prunes dead weak references on read.
            let _ = self.budget.live();
        }
        purged
    }
}

impl Terminal {
    /// Snapshot and live subscription share the producer's scrollback lock so
    /// bytes appear exactly once across the replay/live boundary.
    pub fn subscribe_output(&self, replay: bool) -> (broadcast::Receiver<Arc<TerminalEvent>>, Vec<u8>) {
        self.touch();
        let scrollback = self.scrollback.lock().unwrap();
        let receiver = self.events.subscribe();
        let bytes = if replay { scrollback.snapshot() } else { vec![] };
        (receiver, bytes)
    }

    fn scrollback_len(&self) -> usize {
        self.scrollback.lock().unwrap().len()
    }

    fn trim_scrollback_to(&self, max: usize) {
        self.scrollback.lock().unwrap().trim_to(max);
    }

    pub fn write(&self, data: &[u8]) -> Result<()> {
        self.touch();
        let mut w = self.writer.lock().unwrap();
        w.write_all(data)?;
        w.flush()?;
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        if let Some(master) = self.master.lock().unwrap().as_ref() {
            master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })?;
        }
        let mut info = self.info.lock().unwrap();
        info.cols = cols;
        info.rows = rows;
        Ok(())
    }

    /// Record the process exit once: mark the terminal dead, stamp the retention
    /// clock and tell subscribers. Later calls do nothing.
    fn finish(&self, code: Option<i32>) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut info = self.info.lock().unwrap();
            info.alive = false;
            info.exit_code = code;
        }
        *self.exited_at.lock().unwrap() = Some(Instant::now());
        let _ = self.events.send(Arc::new(TerminalEvent::Exited(code)));
    }

    /// Wait for the process to end, let the reader drain what it wrote, then close the
    /// master so a reader blocked on an open pipe returns, and record the exit.
    fn watch_exit(&self) {
        let code = loop {
            if self.finished.load(Ordering::SeqCst) {
                return;
            }
            match self.child.lock().unwrap().try_wait() {
                Ok(Some(status)) => break Some(status.exit_code() as i32),
                Ok(None) => {}
                Err(_) => break None,
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        // Output the shell wrote before exiting is still in the pipe: wait for it to go quiet.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let seen = self.last_activity();
            std::thread::sleep(Duration::from_millis(150));
            if self.last_activity() == seen || Instant::now() >= deadline {
                break;
            }
        }
        self.finish(code);
        drop(self.master.lock().unwrap().take());
    }

    pub fn info(&self) -> TerminalInfo {
        self.info.lock().unwrap().clone()
    }

    fn touch(&self) {
        *self.last_activity.lock().unwrap() = Instant::now();
    }

    pub fn last_activity(&self) -> Instant {
        *self.last_activity.lock().unwrap()
    }

    /// Whether the shell itself owns the terminal's foreground, meaning it is
    /// sitting at a prompt. `None` when the platform cannot tell.
    pub fn foreground_is_shell(&self) -> Option<bool> {
        #[cfg(unix)]
        {
            let shell = self.child.lock().unwrap().process_id()?;
            let leader = self.master.lock().unwrap().as_ref()?.process_group_leader()?;
            Some(u32::try_from(leader).ok() == Some(shell))
        }
        // portable-pty has no process-group query on Windows.
        #[cfg(not(unix))]
        {
            None
        }
    }
}

/// Environment inherited by a daemon-owned terminal. Provider credentials and other ambient
/// process state stay out; PATH, home, shell, temporary directories, and locale are retained
/// because shells and interactive tools require them.
const SAFE_INHERITED_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "SHELL",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LANGUAGE",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "HOMEDRIVE",
    "HOMEPATH",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
];

const SECRET_ENV_PARTS: &[&str] =
    &["API_KEY", "APIKEY", "ACCESS_KEY", "AUTHORIZATION", "CREDENTIAL", "OAUTH", "PASSWD", "PASSWORD", "PRIVATE_KEY", "SECRET", "TOKEN"];

const ANTIGRAVITY_PROFILE_STORAGE: &str = koko_drivers::antigravity::account::FILE_STORAGE_ENV;

fn terminal_environment(overrides: &BTreeMap<String, String>, thread_id: Option<ThreadId>) -> BTreeMap<String, String> {
    terminal_environment_from(std::env::vars(), overrides, thread_id)
}

fn terminal_environment_from(
    inherited: impl IntoIterator<Item = (String, String)>,
    overrides: &BTreeMap<String, String>,
    thread_id: Option<ThreadId>,
) -> BTreeMap<String, String> {
    let mut env = inherited
        .into_iter()
        .filter(|(key, _)| {
            let upper = key.to_ascii_uppercase();
            SAFE_INHERITED_ENV.iter().any(|allowed| *allowed == upper) || upper.starts_with("LC_")
        })
        .collect::<BTreeMap<_, _>>();
    for (key, value) in overrides {
        let upper = key.to_ascii_uppercase();
        if !upper.is_empty()
            && !upper.contains('=')
            && !upper.contains('\0')
            && upper != "KOKO"
            && upper != "TERM"
            && upper != "COLORTERM"
            && upper != crate::settle::THREAD_MARKER
            && if upper == ANTIGRAVITY_PROFILE_STORAGE {
                key == ANTIGRAVITY_PROFILE_STORAGE && value == "1"
            } else {
                !SECRET_ENV_PARTS.iter().any(|part| upper.contains(part))
            }
        {
            env.insert(key.clone(), value.clone());
        }
    }
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env.insert("KOKO".into(), "1".into());
    if let Some(thread_id) = thread_id {
        env.insert(crate::settle::THREAD_MARKER.into(), thread_id.to_string());
    } else {
        env.remove(crate::settle::THREAD_MARKER);
    }
    env
}

/// The PATH a new terminal will see, for resolving a shell name.
fn terminal_path(overrides: &BTreeMap<String, String>) -> String {
    terminal_environment(overrides, None).get("PATH").cloned().unwrap_or_default()
}

/// The shell for a new terminal: the `KOKO_TERMINAL_SHELL` override when it
/// names a runnable executable, the platform default otherwise. A rejected
/// override is explained in one plain log line; the terminal still opens.
fn resolve_terminal_shell(override_value: Option<&str>, path_var: &str) -> String {
    let Some(value) = override_value.map(str::trim).filter(|v| !v.is_empty()) else {
        return default_shell();
    };
    match find_shell_executable(value, path_var) {
        Ok(program) => program,
        Err(reason) => {
            tracing::warn!(
                shell = %value,
                "ignoring {SHELL_ENV}: {reason}; opening the default shell {} instead",
                default_shell()
            );
            default_shell()
        }
    }
}

/// Resolve a shell name or path to a runnable executable. Arguments are
/// rejected: the value must be one executable name or one full path.
fn find_shell_executable(value: &str, path_var: &str) -> std::result::Result<String, String> {
    if value.chars().any(char::is_whitespace) {
        return Err("arguments are not supported; set only the executable name or its full path".into());
    }
    let is_path = value.contains('/') || value.contains('\\');
    if is_path {
        return match runnable_reason(std::path::Path::new(value), path_var) {
            Ok(()) => Ok(value.to_string()),
            Err(reason) => Err(reason),
        };
    }
    for dir in std::env::split_paths(path_var) {
        let candidate = dir.join(value);
        if runnable_reason(&candidate, path_var).is_ok() {
            return Ok(candidate.display().to_string());
        }
        #[cfg(windows)]
        for ext in [".exe", ".com", ".bat", ".cmd"] {
            let candidate = dir.join(format!("{value}{ext}"));
            if runnable_reason(&candidate, path_var).is_ok() {
                return Ok(candidate.display().to_string());
            }
        }
    }
    Err(format!("{value} was not found on PATH"))
}

/// Why `path` cannot run as a shell, or Ok when it can. A script whose
/// interpreter is missing counts as not runnable: spawning it would open
/// a terminal that dies instantly instead of falling back.
fn runnable_reason(path: &std::path::Path, path_var: &str) -> std::result::Result<(), String> {
    runnable_reason_at(path, path_var, 0)
}

fn runnable_reason_at(path: &std::path::Path, path_var: &str, depth: usize) -> std::result::Result<(), String> {
    if depth > 4 {
        return Err(format!("the interpreter chain for {} is too deep", path.display()));
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return Err(format!("no runnable executable at {}", path.display()));
    };
    if !meta.is_file() {
        return Err(format!("no runnable executable at {}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!("{} is not executable", path.display()));
        }
        if let Some(interpreter) = script_interpreter(path) {
            let resolved = if interpreter.contains('/') {
                runnable_reason_at(std::path::Path::new(&interpreter), path_var, depth + 1).is_ok()
            } else {
                std::env::split_paths(path_var).any(|dir| runnable_reason_at(&dir.join(&interpreter), path_var, depth + 1).is_ok())
            };
            if !resolved {
                return Err(format!("the interpreter {interpreter} for {} is missing", path.display()));
            }
        }
    }
    let _ = path_var;
    Ok(())
}

/// The interpreter a `#!` script names (`env` resolves to its program), or
/// None when the file is not a script.
#[cfg(unix)]
fn script_interpreter(path: &std::path::Path) -> Option<String> {
    let mut buf = [0u8; 256];
    let read = std::fs::File::open(path).ok()?.read(&mut buf).ok()?;
    let head = std::str::from_utf8(&buf[..read]).ok()?;
    let line = head.strip_prefix("#!")?.lines().next()?.trim();
    let mut parts = line.split_whitespace();
    let first = parts.next()?;
    if first.rsplit('/').next() == Some("env") { parts.next().map(str::to_string) } else { Some(first.to_string()) }
}

fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    }
}

/// Windows: the desktop starts the daemon detached, as a new process group, and such a process
/// ignores Ctrl+C, a setting every process it starts inherits. A terminal's shell, and whatever runs
/// in it, then never stopped on Ctrl+C (the PTY delivered it; `ping -t` ran on). Turn Ctrl+C
/// processing back on for the daemon before its first shell starts, so shells inherit it on. The
/// daemon itself has no console, so no Ctrl+C reaches it.
fn allow_ctrl_c() {
    #[cfg(windows)]
    {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
            }
            // SAFETY: a null handler with `add` false only clears this process's ignore-Ctrl+C flag.
            if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
                tracing::warn!("could not turn Ctrl+C processing on for terminal shells");
            }
        });
    }
}

/// The directory a shell starts in. Windows project paths can be stored verbatim (`\\?\D:\x`, what
/// `canonicalize` returns there), and cmd.exe cannot start in one: it says "UNC paths are not supported"
/// and opens in `C:\Windows`. The plain form names the same directory.
fn shell_cwd(cwd: &str) -> String {
    if !cfg!(windows) {
        return cwd.to_string();
    }
    plain_windows_path(cwd)
}

fn plain_windows_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    match path.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => path.to_string(),
    }
}

// portable-pty enables ConPTY's INHERIT_CURSOR flag. Every terminal here starts
// with a fresh, empty screen, so the host can answer its initial position request
// before any client attaches. Consume that request so a renderer cannot reply twice.
// Only ConPTY's startup preamble is searched: a later request from the shell or a
// TUI passes through to the attached renderer untouched.
#[cfg(any(windows, test))]
#[derive(Default)]
struct InitialCursorReport {
    pending: Vec<u8>,
    seen: usize,
    answered: bool,
}

#[cfg(any(windows, test))]
impl InitialCursorReport {
    const PREAMBLE: usize = 256;

    fn push(&mut self, bytes: &[u8]) -> (Vec<u8>, bool) {
        const QUERY: &[u8] = b"\x1b[6n";
        if self.answered {
            return (bytes.to_vec(), false);
        }
        self.seen += bytes.len();
        self.pending.extend_from_slice(bytes);
        if let Some(index) = self.pending.windows(QUERY.len()).position(|part| part == QUERY)
            && self.seen - self.pending.len() + index < Self::PREAMBLE
        {
            self.pending.drain(index..index + QUERY.len());
            self.answered = true;
            return (std::mem::take(&mut self.pending), true);
        }
        if self.seen >= Self::PREAMBLE {
            self.answered = true;
            return (std::mem::take(&mut self.pending), false);
        }
        let keep = (1..QUERY.len()).rev().find(|&len| self.pending.ends_with(&QUERY[..len])).unwrap_or(0);
        let tail = self.pending.split_off(self.pending.len() - keep);
        (std::mem::replace(&mut self.pending, tail), false)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_initial_cursor_request_is_answered_once_even_across_reads() {
        for split in 0..=4 {
            let mut cursor = InitialCursorReport::default();
            assert_eq!(cursor.push(b"ready"), (b"ready".to_vec(), false));
            let query = b"\x1b[6n";
            let first = cursor.push(&query[..split]);
            let second = cursor.push(&query[split..]);
            assert!(first.0.is_empty() && second.0.is_empty());
            assert_eq!(usize::from(first.1) + usize::from(second.1), 1);
            assert_eq!(cursor.push(b"prompt\x1b[6n"), (b"prompt\x1b[6n".to_vec(), false));
        }
        let mut cursor = InitialCursorReport::default();
        assert_eq!(cursor.push(b"before\x1b[6nAfter"), (b"beforeAfter".to_vec(), true));
        // A request after the startup preamble belongs to the renderer.
        let mut cursor = InitialCursorReport::default();
        let output = vec![b'x'; InitialCursorReport::PREAMBLE];
        assert_eq!(cursor.push(&output), (output.clone(), false));
        assert_eq!(cursor.push(b"\x1b[6n"), (b"\x1b[6n".to_vec(), false));
    }

    #[test]
    fn verbatim_windows_paths_become_plain_for_the_shell() {
        use super::plain_windows_path;
        assert_eq!(plain_windows_path(r"\\?\D:\koko\work"), r"D:\koko\work");
        assert_eq!(plain_windows_path(r"\\?\UNC\server\share\dir"), r"\\server\share\dir");
        assert_eq!(plain_windows_path(r"D:\koko"), r"D:\koko");
        // A verbatim path with no plain form (a volume GUID) stays as it is.
        assert_eq!(plain_windows_path(r"\\?\Volume{0}\x"), r"\\?\Volume{0}\x");
    }

    use super::*;

    #[test]
    fn terminal_environment_filters_ambient_credentials_and_secret_overrides() {
        let inherited = BTreeMap::from([
            ("PATH".into(), "/safe/bin".into()),
            ("HOME".into(), "/home/test".into()),
            ("LANG".into(), "en_US.UTF-8".into()),
            ("LC_CTYPE".into(), "en_US.UTF-8".into()),
            ("AWS_SECRET_ACCESS_KEY".into(), "ambient-secret".into()),
            ("UNRELATED_CREDENTIAL".into(), "ambient-secret".into()),
        ]);
        let overrides = BTreeMap::from([
            ("BROWSER".into(), "/tmp/open".into()),
            ("CLAUDE_CONFIG_DIR".into(), "/tmp/claude".into()),
            ("OPENAI_API_KEY".into(), "override-secret".into()),
            ("KOKO_THREAD_ID".into(), "attacker-thread".into()),
            ("TERM".into(), "attacker-term".into()),
        ]);
        let thread_id = Uuid::nil();
        let env = terminal_environment_from(inherited, &overrides, Some(thread_id));

        assert_eq!(env["PATH"], "/safe/bin");
        assert_eq!(env["HOME"], "/home/test");
        assert_eq!(env["LC_CTYPE"], "en_US.UTF-8");
        assert_eq!(env["BROWSER"], "/tmp/open");
        assert_eq!(env["CLAUDE_CONFIG_DIR"], "/tmp/claude");
        assert_eq!(env["TERM"], "xterm-256color");
        assert_eq!(env["COLORTERM"], "truecolor");
        assert_eq!(env["KOKO"], "1");
        assert_eq!(env["KOKO_THREAD_ID"], thread_id.to_string());
        assert!(!env.contains_key("AWS_SECRET_ACCESS_KEY"));
        assert!(!env.contains_key("UNRELATED_CREDENTIAL"));
        assert!(!env.contains_key("OPENAI_API_KEY"));
    }

    #[test]
    fn terminal_environment_keeps_only_the_explicit_antigravity_profile_storage_switch() {
        let inherited = || [(ANTIGRAVITY_PROFILE_STORAGE.into(), "1".into())];
        assert!(!terminal_environment_from(inherited(), &BTreeMap::new(), None).contains_key(ANTIGRAVITY_PROFILE_STORAGE));

        let configured = BTreeMap::from([(ANTIGRAVITY_PROFILE_STORAGE.into(), "1".into())]);
        assert_eq!(terminal_environment_from(inherited(), &configured, None)[ANTIGRAVITY_PROFILE_STORAGE], "1");

        let other = BTreeMap::from([(ANTIGRAVITY_PROFILE_STORAGE.into(), "synthetic-token".into())]);
        assert!(!terminal_environment_from(inherited(), &other, None).contains_key(ANTIGRAVITY_PROFILE_STORAGE));
    }

    #[test]
    fn terminal_environment_does_not_inherit_a_thread_marker_without_a_thread() {
        let inherited = BTreeMap::from([("KOKO_THREAD_ID".into(), "ambient-thread".into())]);
        let overrides = BTreeMap::from([("KOKO_THREAD_ID".into(), "override-thread".into())]);

        assert!(!terminal_environment_from(inherited, &overrides, None).contains_key("KOKO_THREAD_ID"));
    }

    #[cfg(unix)]
    #[test]
    fn byte_lag_resubscription_recovers_bounded_scrollback() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "head -c 4194304 /dev/zero; printf terminal-end".into()]),
            )
            .unwrap();
        let (mut slow, _) = terminal.subscribe_output(false);
        assert!(wait_until(|| !terminal.info().alive));
        assert!(matches!(slow.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))));
        let (_, bytes) = terminal.subscribe_output(true);
        // Retention is far above the old 512 KiB cap: all 4 MiB of output
        // plus the tail marker survive for the resubscription.
        assert!(bytes.len() > 4 * 1024 * 1024, "retained only {} bytes", bytes.len());
        assert!(bytes.len() <= SCROLLBACK_MAX_BYTES + b"terminal-end".len());
        assert!(bytes.ends_with(b"terminal-end"));
        manager.close(terminal.info().id).unwrap();
    }

    #[test]
    fn scrollback_trims_at_line_boundaries_by_lines_and_bytes() {
        let mut sb = Scrollback::default();
        for i in 0..(SCROLLBACK_MAX_LINES + 100) {
            sb.push(format!("line-{i}\n").as_bytes());
        }
        assert_eq!(sb.lines(), SCROLLBACK_MAX_LINES);
        let text = String::from_utf8(sb.snapshot()).unwrap();
        assert!(text.starts_with("line-100\n"), "replay must start at a line boundary");
        assert!(text.ends_with(&format!("line-{}\n", SCROLLBACK_MAX_LINES + 99)));

        // Byte bound: long lines trim whole lines from the front.
        let mut sb = Scrollback::default();
        let line = format!("{}\n", "x".repeat(1024));
        for _ in 0..10_000 {
            sb.push(line.as_bytes());
        }
        assert!(sb.len() <= SCROLLBACK_MAX_BYTES);
        assert!(sb.snapshot().starts_with(b"xxx"));
        assert_eq!(sb.snapshot().iter().filter(|b| **b == b'\n').count(), sb.lines());

        // A single line beyond the byte budget keeps its tail.
        let mut sb = Scrollback::default();
        sb.push(&vec![b'y'; SCROLLBACK_MAX_BYTES + 10]);
        assert_eq!(sb.len(), SCROLLBACK_MAX_BYTES);
    }

    #[cfg(unix)]
    #[test]
    fn over_two_mebibytes_replays_its_tail_after_resubscription() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    "pad=$(printf 'x%.0s' $(seq 990)); i=0; while [ $i -lt 20000 ]; do printf 'row-%06d %s\\n' $i \"$pad\"; i=$((i+1)); done".into(),
                ]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "producer did not exit");
        let (_, bytes) = terminal.subscribe_output(true);
        assert!(bytes.len() > 2 * 1024 * 1024, "retained only {} bytes", bytes.len());
        let text = String::from_utf8(bytes).unwrap();
        // Line boundaries intact: every retained line is whole and ordered.
        let mut last = None;
        for line in text.lines() {
            let n: usize =
                line.strip_prefix("row-").and_then(|rest| rest.split(' ').next()).and_then(|n| n.parse().ok()).expect("whole line");
            if let Some(prev) = last {
                assert_eq!(n, prev + 1, "lines must stay consecutive");
            }
            last = Some(n);
        }
        assert_eq!(last, Some(19_999));
        assert!(manager.scrollback_bytes() > 2 * 1024 * 1024, "storage accounting must see the retained bytes");
        manager.close(terminal.info().id).unwrap();
        assert_eq!(manager.scrollback_bytes(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn the_shared_budget_trims_exited_terminals_first() {
        let manager = TerminalManager::with_budget_cap(64 * 1024);
        let cwd = std::env::temp_dir().display().to_string();
        let produce = |manager: &TerminalManager| {
            manager
                .create(
                    None,
                    None,
                    cwd.clone(),
                    80,
                    24,
                    Some(vec![
                        "/bin/sh".into(),
                        "-c".into(),
                        "i=0; while [ $i -lt 2000 ]; do printf 'row-%06d abcdefghij\\n' $i; i=$((i+1)); done".into(),
                    ]),
                )
                .unwrap()
        };
        let first = produce(&manager);
        assert!(wait_until(|| !first.info().alive));
        assert!(first.scrollback_len() > 0);
        let second = produce(&manager);
        assert!(wait_until(|| !second.info().alive));
        // Both together exceed the 64 KiB budget: the exited first terminal
        // gave up scrollback so the total fits, the newest tail survives.
        assert!(manager.scrollback_bytes() <= 64 * 1024, "total {} over budget", manager.scrollback_bytes());
        let (_, bytes) = second.subscribe_output(true);
        assert!(String::from_utf8_lossy(&bytes).contains("row-001999 abcdefghij"), "newest tail must survive");
        assert!(first.scrollback_len() < second.scrollback_len(), "exited terminal should be trimmed first");
        manager.close(first.info().id).unwrap();
        manager.close(second.info().id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shell_override_resolution_accepts_names_and_paths_and_rejects_the_rest() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("koko-shell-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("myshell");
        std::fs::write(&fake, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path_var = dir.display().to_string();

        // Name on PATH and full path both resolve.
        assert_eq!(resolve_terminal_shell(Some("myshell"), &path_var), fake.display().to_string());
        assert_eq!(resolve_terminal_shell(Some(&fake.display().to_string()), ""), fake.display().to_string());
        // Arguments, missing names, and missing paths fall back to the default.
        assert_eq!(resolve_terminal_shell(Some("myshell -l"), &path_var), default_shell());
        assert_eq!(resolve_terminal_shell(Some("no-such-shell-xyz"), &path_var), default_shell());
        assert_eq!(resolve_terminal_shell(Some("/no/such/shell"), &path_var), default_shell());
        // Unset and blank keep the default.
        assert_eq!(resolve_terminal_shell(None, &path_var), default_shell());
        assert_eq!(resolve_terminal_shell(Some("  "), &path_var), default_shell());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_unstartable_shell_override_falls_back_to_the_default_shell() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("koko-shell-fallback-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        // Runnable by permission bits, but its interpreter does not exist,
        // so spawning it fails.
        let fake = dir.join("badshell");
        std::fs::write(&fake, "#!/nonexistent/interpreter\nexit 0\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();

        let manager = TerminalManager::default();
        let terminal = manager
            .create_impl(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                None,
                &Default::default(),
                Some(fake.display().to_string()),
            )
            .expect("terminal must open with the default shell");
        assert!(terminal.info().alive);
        assert_eq!(terminal.info().title, default_shell().rsplit('/').next().unwrap());
        manager.close(terminal.info().id).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_override_runs_for_new_shell_terminals() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create_impl(None, None, std::env::temp_dir().display().to_string(), 80, 24, None, &Default::default(), Some("/bin/sh".into()))
            .unwrap();
        assert_eq!(terminal.info().title, "sh");
        terminal.write(b"echo override-shell-works\n").unwrap();
        assert!(wait_until(|| {
            let (_, bytes) = terminal.subscribe_output(true);
            String::from_utf8_lossy(&bytes).contains("override-shell-works")
        }));
        manager.close(terminal.info().id).unwrap();
    }

    #[cfg(unix)]
    fn wait_until(check: impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn idle_shells_are_released_only_when_detached_and_at_a_prompt() {
        let manager = TerminalManager::default();
        let terminal =
            manager.create(None, None, std::env::temp_dir().display().to_string(), 80, 24, Some(vec!["/bin/sh".into()])).unwrap();
        assert!(wait_until(|| terminal.foreground_is_shell() == Some(true)), "shell never reached its prompt");

        // A foreground job keeps the terminal, however idle it looks.
        terminal.write(b"sleep 30\n").unwrap();
        assert!(wait_until(|| terminal.foreground_is_shell() == Some(false)), "foreground job was not detected");
        *terminal.last_activity.lock().unwrap() = Instant::now() - Duration::from_secs(3600);
        assert!(manager.release_idle(Some(Duration::from_secs(60))).is_empty());

        // Back at the prompt, a subscribed client still keeps it.
        terminal.write(&[0x03]).unwrap();
        assert!(wait_until(|| terminal.foreground_is_shell() == Some(true)), "shell did not return to its prompt");
        *terminal.last_activity.lock().unwrap() = Instant::now() - Duration::from_secs(3600);
        let (subscriber, _) = terminal.subscribe_output(false);
        *terminal.last_activity.lock().unwrap() = Instant::now() - Duration::from_secs(3600);
        assert!(manager.release_idle(Some(Duration::from_secs(60))).is_empty());
        drop(subscriber);

        // Detached, idle, and at the prompt: released. Disabled sweeps never release.
        assert!(manager.release_idle(None).is_empty());
        let released = manager.release_idle(Some(Duration::from_secs(60)));
        assert_eq!(released.len(), 1);
        assert_eq!(released[0].id, terminal.info().id);
        assert!(manager.get(terminal.info().id).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn exit_is_recorded_once_and_late_finishes_are_ignored() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "exit 4".into()]),
            )
            .unwrap();
        let (mut events, _) = terminal.subscribe_output(false);
        assert!(wait_until(|| !terminal.info().alive), "command did not exit");
        // The exit watcher Windows runs lands on the same path after the reader.
        terminal.finish(Some(9));
        terminal.watch_exit();
        assert_eq!(terminal.info().exit_code, Some(4));
        let mut exits = 0;
        while let Ok(event) = events.try_recv() {
            if matches!(event.as_ref(), TerminalEvent::Exited(_)) {
                exits += 1;
            }
        }
        assert!(exits <= 1, "Exited sent {exits} times");
        assert!(terminal.resize(100, 30).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn exited_terminals_are_listed_until_retention_passes() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "exit 3".into()]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "command did not exit");
        assert_eq!(terminal.info().exit_code, Some(3));
        assert_eq!(manager.alive(), 0);
        assert_eq!(manager.purge_exited(EXITED_RETENTION), 0);
        assert!(manager.get(terminal.info().id).is_some());
        assert_eq!(manager.purge_exited(Duration::ZERO), 1);
        assert!(manager.get(terminal.info().id).is_none());
    }
}
