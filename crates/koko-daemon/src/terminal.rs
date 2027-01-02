//! Server-owned pseudo-terminals. Output is retained in a bounded scrollback
//! and fanned out to subscribed connections as `terminal.output` notifications.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::bounded_broadcast as broadcast;
use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use koko_protocol::methods::{TerminalActivityKind, TerminalActivityNotification, TerminalInfo};
use koko_protocol::*;
use koko_store::{NewCommandHistory, Store};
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
/// Input queued per terminal while its program is not reading. A paste
/// frame carries at most 32 KiB, so this holds several frames; past it,
/// input is refused whole instead of growing daemon memory (#2550).
const INPUT_QUEUE_MAX_BYTES: usize = 256 * 1024;

/// Environment variable naming the shell executable for new terminals
/// (a name resolved on PATH or a full path; arguments are not accepted).
const SHELL_ENV: &str = "KOKO_TERMINAL_SHELL";

/// Whether a set of visibility votes pauses polling: some connection is
/// open and none of them is visible.
fn paused(votes: &HashMap<Uuid, bool>) -> bool {
    !votes.is_empty() && votes.values().all(|visible| !visible)
}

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

/// A command the capture recognized as started in a terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartedCommand {
    pub terminal_id: TerminalId,
    pub thread_id: Option<ThreadId>,
    pub cwd: String,
    pub command: String,
}

/// Where captured commands go. The daemon wires the store-backed sink; tests
/// and harnesses without one simply record nothing.
pub trait CommandHistorySink: Send + Sync {
    /// Record a started command; returns its history id when stored.
    fn started(&self, command: StartedCommand) -> Option<i64>;
    /// Stamp a recorded command's exit (`None` when the shell never reported one).
    fn finished(&self, id: i64, exit_code: Option<i32>);
}

/// The store-backed sink: resolves the project from the thread (or the cwd's
/// project), masks secret-looking text, and persists locally. A secret-like
/// command persists only in its masked form; the raw text is dropped here.
pub struct StoreCommandHistory {
    store: Store,
}

impl StoreCommandHistory {
    pub fn new(store: Store) -> Self {
        Self { store }
    }

    fn project_for(&self, command: &StartedCommand) -> (Option<ProjectId>, Option<String>) {
        if let Some(thread_id) = command.thread_id
            && let Ok(Some(thread)) = self.store.thread_get(thread_id)
        {
            let name = self.store.project_get(thread.project_id).ok().flatten().map(|p| p.name);
            return (Some(thread.project_id), name);
        }
        // Longest project path containing the cwd.
        let mut best: Option<(usize, ProjectId, String)> = None;
        if let Ok(projects) = self.store.projects_list() {
            for project in projects {
                let path = project.path.trim_end_matches('/');
                if (command.cwd == path || command.cwd.starts_with(&format!("{path}/")))
                    && best.as_ref().is_none_or(|(len, _, _)| path.len() > *len)
                {
                    best = Some((path.len(), project.id, project.name));
                }
            }
        }
        match best {
            Some((_, id, name)) => (Some(id), Some(name)),
            None => (None, None),
        }
    }
}

impl CommandHistorySink for StoreCommandHistory {
    fn started(&self, command: StartedCommand) -> Option<i64> {
        let (project_id, project_name) = self.project_for(&command);
        let (display_command, secret_like) = mask_command(&command.command);
        let stored_command = if secret_like { display_command.clone() } else { command.command };
        let row = NewCommandHistory {
            terminal_id: command.terminal_id,
            thread_id: command.thread_id,
            project_id,
            project_name,
            cwd: command.cwd,
            command: stored_command,
            display_command,
            secret_like,
            started_at: Utc::now(),
        };
        match self.store.command_history_insert(&row) {
            Ok(id) => Some(id),
            Err(error) => {
                tracing::debug!(%error, "command history insert failed");
                None
            }
        }
    }

    fn finished(&self, id: i64, exit_code: Option<i32>) {
        if let Err(error) = self.store.command_history_finish(id, exit_code, Utc::now()) {
            tracing::debug!(%error, "command history finish failed");
        }
    }
}

/// One terminal's input queue, drained in order by its own writer thread.
/// A program that is not reading its stdin fills the PTY buffer and parks
/// only that thread; input to other terminals never waits behind it, and
/// the caller that queued the bytes is answered as soon as they are
/// accepted (#2550). The bound counts bytes accepted but not yet written,
/// including the chunk the writer is blocked on.
struct InputQueue {
    max_bytes: usize,
    state: Mutex<InputState>,
    ready: Condvar,
}

#[derive(Default)]
struct InputState {
    chunks: VecDeque<Vec<u8>>,
    /// Bytes accepted but not yet fully written to the PTY.
    pending_bytes: usize,
    /// The terminal was closed: queued bytes are dropped, new ones refused.
    closed: bool,
    /// The writer thread hit a write error and stopped. It surfaces on the
    /// next input instead of the one that failed, which was already
    /// answered when its bytes were queued.
    failure: Option<String>,
}

impl InputQueue {
    fn new(max_bytes: usize) -> Arc<Self> {
        Arc::new(Self { max_bytes, state: Mutex::new(InputState::default()), ready: Condvar::new() })
    }

    /// Accept one frame whole or refuse it whole, so a submitted command is
    /// never sent without its Enter.
    fn push(&self, data: &[u8]) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if let Some(failure) = &state.failure {
            return Err(anyhow!("terminal input failed: {failure}"));
        }
        if state.closed {
            return Err(anyhow!("terminal is closed"));
        }
        if data.len() > self.max_bytes {
            return Err(anyhow!("terminal input frame is larger than the {} KiB queue; send it in smaller pieces", self.max_bytes / 1024));
        }
        if state.pending_bytes + data.len() > self.max_bytes {
            return Err(anyhow!(
                "terminal is not reading its input and {} KiB is already queued; wait for the program to read or close the terminal",
                state.pending_bytes / 1024
            ));
        }
        state.pending_bytes += data.len();
        state.chunks.push_back(data.to_vec());
        self.ready.notify_one();
        Ok(())
    }

    /// Drop what is queued and refuse the rest. The writer thread may stay
    /// parked in a write to a PTY nobody reads; closing never waits for it,
    /// and the write ends when the terminal's processes are gone.
    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.chunks.clear();
        state.pending_bytes = 0;
        self.ready.notify_one();
    }

    /// Drain the queue into the PTY until it closes or a write fails.
    fn run_writer(&self, mut writer: Box<dyn Write + Send>) {
        loop {
            let chunk = {
                let mut state = self.state.lock().unwrap();
                loop {
                    if state.closed {
                        return;
                    }
                    if let Some(chunk) = state.chunks.pop_front() {
                        break chunk;
                    }
                    state = self.ready.wait(state).unwrap();
                }
            };
            let written = writer.write_all(&chunk).and_then(|()| writer.flush());
            let mut state = self.state.lock().unwrap();
            match written {
                Ok(()) => state.pending_bytes = state.pending_bytes.saturating_sub(chunk.len()),
                Err(error) => {
                    if !state.closed {
                        state.failure = Some(error.to_string());
                    }
                    state.chunks.clear();
                    state.pending_bytes = 0;
                    return;
                }
            }
        }
    }
}

pub struct Terminal {
    command: Option<Vec<String>>,
    pub info: Mutex<TerminalInfo>,
    /// Command-history capture for this terminal (#113). Only interactive
    /// shells record: sign-in and agent-run terminals (an explicit command)
    /// never do, so pasted codes and agent prompts stay out of history.
    capture: Mutex<CaptureState>,
    capture_enabled: bool,
    history: Arc<Mutex<Option<Arc<dyn CommandHistorySink>>>>,
    /// Taken (closed) once the process has exited and its output is drained.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    /// Bounded input queue drained by this terminal's writer thread.
    input: Arc<InputQueue>,
    scrollback: Mutex<Scrollback>,
    budget: Arc<ScrollbackBudget>,
    pub events: broadcast::Sender<Arc<TerminalEvent>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    /// Windows only: the job holding the shell and everything it starts, so
    /// closing the terminal ends the whole tree as a hangup does on Unix.
    /// `None` for sign-in terminals (a browser they open must survive) and
    /// when the job could not be set up, which is logged at creation.
    #[cfg(windows)]
    job: Option<windows_job::Job>,
    /// Last input, output, or subscription. Idle release counts from here.
    last_activity: Mutex<Instant>,
    /// When the process ended; the record is purged after `EXITED_RETENTION`.
    exited_at: Mutex<Option<Instant>>,
    /// Set by the first `finish`, so the reader and the exit watcher record one exit.
    finished: AtomicBool,
    /// Where `terminal.activity` reports go (#115): every connection that may
    /// operate terminals, subscribed to this terminal or not.
    activity: tokio::sync::broadcast::Sender<TerminalActivityNotification>,
    /// The last output report and the bytes written since it, so a chatty
    /// program reports at most once a second however much it writes.
    output_notice: Mutex<(Option<Instant>, u64)>,
    /// The user (or the idle sweep, or shutdown) closed this terminal: its
    /// exit is not news and never reports `exited` activity.
    closed: AtomicBool,
    /// The output reader reached end of file. On unix the exit watcher
    /// records the exit, so the reader only reports that it drained.
    #[cfg_attr(not(unix), allow(dead_code, reason = "only the unix exit watcher reads it"))]
    reader_done: AtomicBool,
    /// Serializes a deliberate close's kill against the exit watcher's
    /// hangup of leftover session processes, so the shell is never reaped
    /// (freeing its session id for reuse) while leftovers are signalled.
    teardown: Mutex<()>,
}

/// Per-terminal command capture (#113). Two best-effort sources feed it:
///
/// - Input: the typed line is reconstructed from `terminals.input` bytes
///   (printables, backspace, Ctrl-U/W/C). Cursor motion, completion, and
///   history recall mark the line untrusted and it is skipped, so a record
///   never claims text the user did not type.
/// - Output: OSC 133 markers supply the exit code (`133;D;<code>`) and, when
///   a shell includes it, the command text (`133;C;<cmdline>`); OSC 7 tracks
///   the working directory. Shells without integration still record the
///   command text, with no exit code.
#[derive(Default)]
struct CaptureState {
    line: String,
    /// The line was edited in ways the reconstruction cannot model.
    untrusted: bool,
    paste: bool,
    esc: InputEsc,
    utf8: Vec<u8>,
    /// The history row of the command currently running, when stored.
    current: Option<i64>,
    cwd: String,
    osc: OscScanner,
    /// Shell integration is installed, so a finish marker only counts after
    /// the shell confirmed the command started. Integrated shells report a
    /// finish at the first prompt too; without this guard that report can
    /// close a command typed during startup with the prompt's exit code.
    require_start: bool,
    /// The shell confirmed the current command started (`133;C` seen).
    saw_start: bool,
    /// When the current command started (typed Enter or `133;C`), for the
    /// `terminal.activity` duration (#115). Cleared when it finishes.
    command_started_at: Option<Instant>,
}

#[derive(Default, PartialEq)]
enum InputEsc {
    #[default]
    None,
    Esc,
    Csi(String),
    Osc,
    OscEsc,
    Ss3,
}

#[derive(Default)]
struct OscScanner {
    state: OscState,
    payload: Vec<u8>,
}

#[derive(Default, PartialEq)]
enum OscState {
    #[default]
    Normal,
    Esc,
    Osc,
    OscEsc,
}

enum OscEvent {
    CommandStarted(Option<String>),
    CommandFinished(Option<i32>),
    CwdChanged(String),
}

impl OscScanner {
    fn feed(&mut self, bytes: &[u8], events: &mut Vec<OscEvent>) {
        for &byte in bytes {
            match self.state {
                OscState::Normal => {
                    if byte == 0x1b {
                        self.state = OscState::Esc;
                    }
                }
                OscState::Esc => {
                    self.state = if byte == b']' {
                        self.payload.clear();
                        OscState::Osc
                    } else if byte == 0x1b {
                        OscState::Esc
                    } else {
                        OscState::Normal
                    };
                }
                OscState::Osc => match byte {
                    0x07 => {
                        self.finish(events);
                        self.state = OscState::Normal;
                    }
                    0x1b => self.state = OscState::OscEsc,
                    _ => {
                        if self.payload.len() < 4096 {
                            self.payload.push(byte);
                        }
                    }
                },
                OscState::OscEsc => {
                    if byte == b'\\' {
                        self.finish(events);
                        self.state = OscState::Normal;
                    } else {
                        self.state = OscState::Osc;
                        if self.payload.len() < 4096 {
                            self.payload.push(0x1b);
                            self.payload.push(byte);
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, events: &mut Vec<OscEvent>) {
        let payload = String::from_utf8_lossy(&self.payload).into_owned();
        self.payload.clear();
        if let Some(rest) = payload.strip_prefix("133;") {
            let mut parts = rest.splitn(2, ';');
            match parts.next() {
                Some("C") => events.push(OscEvent::CommandStarted(parts.next().map(str::to_string).filter(|cmd| !cmd.trim().is_empty()))),
                Some("D") => events.push(OscEvent::CommandFinished(parts.next().and_then(|code| code.trim().parse::<i32>().ok()))),
                _ => {}
            }
        } else if let Some(path) = payload.strip_prefix("7;").and_then(osc7_path) {
            events.push(OscEvent::CwdChanged(path));
        }
    }
}

/// `file://host/path` (percent-encoded) to the plain path.
fn osc7_path(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let slash = rest.find('/')?;
    let encoded = &rest[slash..];
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let (Some(hi), Some(lo)) =
                (bytes.get(i + 1).and_then(|b| char::from(*b).to_digit(16)), bytes.get(i + 2).and_then(|b| char::from(*b).to_digit(16)))
        {
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let path = String::from_utf8(out).ok().filter(|path| !path.is_empty())?;
    // A Windows drive path arrives as `/C:/work` (the slash after the host
    // in `file://localhost/C:/work`); record the plain drive form.
    let bytes = path.as_bytes();
    if bytes.len() > 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' && bytes[3] == b'/' {
        return Some(path[1..].to_string());
    }
    Some(path)
}

impl CaptureState {
    fn new(cwd: String, require_start: bool) -> Self {
        Self { cwd, require_start, ..Default::default() }
    }

    /// Feed input bytes; returns a command to record when Enter commits a trusted line.
    fn feed_input(&mut self, bytes: &[u8]) -> Option<String> {
        let mut committed = None;
        for &byte in bytes {
            if self.esc != InputEsc::None {
                self.feed_escape(byte);
                continue;
            }
            match byte {
                0x1b => self.esc = InputEsc::Esc,
                b'\r' | b'\n' => {
                    let line = std::mem::take(&mut self.line);
                    let trusted = !self.untrusted;
                    self.untrusted = false;
                    self.paste = false;
                    self.utf8.clear();
                    if trusted && !line.trim().is_empty() {
                        committed = Some(line.trim().to_string());
                    }
                }
                0x7f | 0x08 => {
                    self.line.pop();
                }
                // Ctrl-C cancels the line; Ctrl-U clears it. Both reset trust.
                0x03 | 0x15 => {
                    self.line.clear();
                    self.untrusted = false;
                }
                // Ctrl-W deletes the word before the cursor (modeled at line end).
                0x17 => {
                    let trimmed = self.line.trim_end_matches(' ');
                    let cut = trimmed.rfind(' ').map_or(0, |index| index + 1);
                    self.line.truncate(cut);
                }
                // Tab completes and other controls edit in ways we cannot model.
                0x00..=0x1f => self.untrusted = true,
                _ => {
                    self.utf8.push(byte);
                    match std::str::from_utf8(&self.utf8) {
                        Ok(text) => {
                            self.line.push_str(text);
                            self.utf8.clear();
                        }
                        Err(error) if error.error_len().is_some() => {
                            self.utf8.clear();
                            self.untrusted = true;
                        }
                        Err(_) => {}
                    }
                    if self.line.len() > 8192 {
                        self.untrusted = true;
                        // The cap is bytes, so it can land inside a character.
                        let mut cut = 8192;
                        while !self.line.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        self.line.truncate(cut);
                    }
                }
            }
        }
        committed
    }

    fn feed_escape(&mut self, byte: u8) {
        match std::mem::replace(&mut self.esc, InputEsc::None) {
            InputEsc::Esc => {
                self.esc = match byte {
                    b'[' => InputEsc::Csi(String::new()),
                    b']' => InputEsc::Osc,
                    b'O' => InputEsc::Ss3,
                    _ => {
                        self.untrusted = true;
                        InputEsc::None
                    }
                };
            }
            InputEsc::Csi(mut params) => {
                if (0x40..=0x7e).contains(&byte) {
                    // Bracketed paste brackets the pasted text; it stays trusted.
                    if byte == b'~' && params == "200" {
                        self.paste = true;
                    } else if byte == b'~' && params == "201" {
                        self.paste = false;
                    } else {
                        self.untrusted = true;
                    }
                } else {
                    params.push(byte as char);
                    self.esc = InputEsc::Csi(params);
                }
            }
            InputEsc::Osc => {
                self.esc = match byte {
                    0x07 => {
                        self.untrusted = true;
                        InputEsc::None
                    }
                    0x1b => InputEsc::OscEsc,
                    _ => InputEsc::Osc,
                };
            }
            InputEsc::OscEsc => {
                self.untrusted = true;
                if byte != b'\\' {
                    self.esc = InputEsc::Osc;
                }
            }
            InputEsc::Ss3 => self.untrusted = true,
            InputEsc::None => {}
        }
    }

    fn feed_output(&mut self, bytes: &[u8]) -> Vec<OscEvent> {
        let mut events = Vec::new();
        self.osc.feed(bytes, &mut events);
        events
    }
}

const MASK: &str = "••••";

/// Mask secret-looking parts of a command for display. Returns the masked text
/// and whether anything was masked. Reuses the log token scrubber, then masks
/// secret-named assignments, secret flags, URL passwords, and known credential
/// prefixes. When anything is masked the caller stores this form only, so
/// the secret-looking text itself is never persisted or sent to a client.
pub fn mask_command(command: &str) -> (String, bool) {
    let mut masked = crate::auth::redact_tokens(command);
    masked = mask_assignments(&masked);
    masked = mask_flags(&masked);
    masked = mask_url_passwords(&masked);
    masked = mask_credential_prefixes(&masked);
    let secret_like = masked != command;
    (masked, secret_like)
}

fn is_secret_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    SECRET_ENV_PARTS.iter().any(|part| upper.contains(part))
        || upper.contains("PASSWD")
        || upper.contains("AUTH")
        || upper.ends_with("_KEY")
        || upper == "KEY"
}

/// Replace the value after `end` (a quoted string or a bare token) with the mask.
fn mask_value_at(text: &str, end: usize, out: &mut String) -> usize {
    let bytes = text.as_bytes();
    let mut i = end;
    if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
        let quote = bytes[i];
        out.push(quote as char);
        out.push_str(MASK);
        i += 1;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        if i < bytes.len() {
            out.push(quote as char);
            i += 1;
        }
        return i;
    }
    let start = i;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b';' | b'|' | b'&' | b')' | b'"' | b'\'') {
        i += 1;
    }
    if i > start {
        out.push_str(MASK);
    }
    i
}

fn mask_assignments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let name_start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-' | b'.')) {
            i += 1;
        }
        if i > name_start && i < bytes.len() && bytes[i] == b'=' && is_secret_name(&text[name_start..i]) {
            out.push_str(&text[name_start..=i]);
            i = mask_value_at(text, i + 1, &mut out);
            continue;
        }
        if i == name_start {
            let ch = text[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        } else {
            out.push_str(&text[name_start..i]);
        }
    }
    out
}

const SECRET_FLAGS: &[&str] = &[
    "--password",
    "--passwd",
    "--token",
    "--api-key",
    "--apikey",
    "--secret",
    "--auth",
    "--access-token",
    "--private-key",
    "--client-secret",
];

fn mask_flags(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || bytes[i - 1].is_ascii_whitespace();
        let flag = boundary.then(|| SECRET_FLAGS.iter().find(|flag| text[i..].starts_with(**flag))).flatten();
        if let Some(flag) = flag {
            let after = i + flag.len();
            if after < bytes.len() && bytes[after] == b'=' {
                out.push_str(&text[i..=after]);
                i = mask_value_at(text, after + 1, &mut out);
                continue;
            }
            if after < bytes.len() && bytes[after].is_ascii_whitespace() {
                out.push_str(&text[i..after]);
                let mut j = after;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    out.push(bytes[j] as char);
                    j += 1;
                }
                i = mask_value_at(text, j, &mut out);
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn mask_url_passwords(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("://") {
        let authority_start = index + 3;
        let authority_end = rest[authority_start..]
            .find(|c: char| c.is_whitespace() || c == '/' || c == '"' || c == '\'')
            .map_or(rest.len(), |offset| authority_start + offset);
        let authority = &rest[authority_start..authority_end];
        if let Some(at) = authority.rfind('@')
            && let Some(colon) = authority[..at].find(':')
        {
            out.push_str(&rest[..authority_start + colon + 1]);
            out.push_str(MASK);
            out.push_str(&rest[authority_start + at..authority_end]);
            rest = &rest[authority_end..];
            continue;
        }
        out.push_str(&rest[..authority_end]);
        rest = &rest[authority_end..];
    }
    out.push_str(rest);
    out
}

const CREDENTIAL_PREFIXES: &[&str] = &[
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "glpat-",
    "sk-proj-",
    "sk-",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "xoxs-",
    "AKIA",
    "AIza",
];

fn mask_credential_prefixes(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        let prefix = boundary.then(|| CREDENTIAL_PREFIXES.iter().find(|prefix| text[i..].starts_with(**prefix))).flatten();
        if let Some(prefix) = prefix {
            let mut end = i + prefix.len();
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-')) {
                end += 1;
            }
            if end > i + prefix.len() + 4 {
                out.push_str(MASK);
                i = end;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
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
    history: Arc<Mutex<Option<Arc<dyn CommandHistorySink>>>>,
    /// Where provider account commands (#295) are planned from, refreshed at
    /// every shell terminal so renames and removals land in the next one.
    account_commands: Arc<Mutex<Option<crate::account_commands::SourceFn>>>,
    /// `terminal.activity` reports from every terminal this manager owns.
    activity: tokio::sync::broadcast::Sender<TerminalActivityNotification>,
    /// Per-connection visibility votes (`terminals.visibility`), keyed by
    /// connection id. A connection starts visible and its vote is removed
    /// when it closes, so a stuck hidden vote can never outlive its client.
    visibility: Arc<Mutex<HashMap<Uuid, bool>>>,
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
            history: Arc::new(Mutex::new(None)),
            account_commands: Arc::new(Mutex::new(None)),
            activity: tokio::sync::broadcast::channel(1024).0,
            visibility: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Follow `terminal.activity` (#115): output heartbeats, finished shell
    /// commands, and programs that exited on their own. No output text.
    pub fn subscribe_activity(&self) -> tokio::sync::broadcast::Receiver<TerminalActivityNotification> {
        self.activity.subscribe()
    }

    /// Register a freshly opened client connection. It starts visible: a
    /// client that never reports visibility never causes a pause.
    pub fn connection_opened(&self, connection: Uuid) {
        self.visibility.lock().unwrap().insert(connection, true);
    }

    /// Withdraw a closing connection's vote. Returns whether polling was
    /// paused and this close resumed it (the last hidden client leaving,
    /// whether or not any connection remains).
    pub fn connection_closed(&self, connection: Uuid) -> bool {
        let mut votes = self.visibility.lock().unwrap();
        let was_paused = paused(&votes);
        votes.remove(&connection);
        was_paused && !paused(&votes)
    }

    /// Record one connection's visibility vote. Returns `(paused, resumed)`:
    /// whether polling is paused now, and whether this vote resumed it.
    pub fn set_connection_visibility(&self, connection: Uuid, visible: bool) -> (bool, bool) {
        let mut votes = self.visibility.lock().unwrap();
        let was_paused = paused(&votes);
        votes.insert(connection, visible);
        let now_paused = paused(&votes);
        (now_paused, was_paused && !now_paused)
    }

    /// Terminal polling pauses only while at least one connection is open
    /// and every open connection has voted hidden. One visible client, a
    /// client that never reported, or no clients at all keeps it running,
    /// so a hidden phone can never freeze a desktop that is watching.
    pub fn polling_paused(&self) -> bool {
        paused(&self.visibility.lock().unwrap())
    }

    /// Bytes of terminal scrollback retained in memory, for storage stats.
    pub fn scrollback_bytes(&self) -> u64 {
        self.budget.total_bytes() as u64
    }
}

impl TerminalManager {
    /// Attach the command-history sink (#113). Terminals created afterwards
    /// record into it; without one, capture still runs but stores nothing.
    pub fn set_history_sink(&self, sink: Arc<dyn CommandHistorySink>) {
        *self.history.lock().unwrap() = Some(sink);
    }

    /// Attach the provider account command source (#295). Shell terminals
    /// created afterwards regenerate the account commands and put their
    /// folder first on `PATH`; without one, terminals open as before.
    pub fn set_account_command_source(&self, source: crate::account_commands::SourceFn) {
        *self.account_commands.lock().unwrap() = Some(source);
    }

    /// Regenerate the account commands for a shell about to open, returning
    /// their folder when any command exists. Best-effort: a folder that
    /// cannot be written is logged and the terminal still opens.
    fn account_command_dir(&self, path_var: &str) -> Option<std::path::PathBuf> {
        let source = self.account_commands.lock().unwrap().clone()?;
        match crate::account_commands::regenerate(&source(), path_var) {
            Ok(dir) => dir,
            Err(error) => {
                tracing::warn!(%error, "provider account commands unavailable in this terminal");
                None
            }
        }
    }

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
        self.create_impl(requested_id, thread_id, cwd, cols, rows, command, env, std::env::var(SHELL_ENV).ok(), true)
    }

    /// A sign-in terminal. On Windows its process tree is not owned: a
    /// sign-in can open the user's browser as its child, and ending the
    /// terminal must not kill that browser. Same choice as the interactive
    /// provider trees in `koko_drivers::process_tree`.
    #[allow(clippy::too_many_arguments)]
    pub fn create_sign_in_with_env(
        &self,
        thread_id: Option<ThreadId>,
        cwd: String,
        cols: u16,
        rows: u16,
        command: Vec<String>,
        env: &std::collections::BTreeMap<String, String>,
    ) -> Result<Arc<Terminal>> {
        self.create_impl(None, thread_id, cwd, cols, rows, Some(command), env, std::env::var(SHELL_ENV).ok(), false)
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
        own_tree: bool,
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
        // Shell integration for command history (#113), prepared per program
        // so a fallback shell gets its own hooks: fish takes hooks on its
        // command line; zsh gets a wrapper ZDOTDIR; bash gets PS0 and
        // PROMPT_COMMAND markers; PowerShell gets a prompt wrapper installed
        // after the user's profile loads. The returned flag is whether a
        // finish marker only counts after a start marker: PowerShell has no
        // pre-command hook, so its wrapper reports finishes only and guards
        // the first and empty prompts itself, by history id.
        let prepare = |program: &str| -> (Vec<String>, BTreeMap<String, String>, bool) {
            let mut args = args.clone();
            let mut env_map = terminal_environment(env, thread_id);
            let mut shell_integration = false;
            if command.is_none() {
                // Provider account commands (#295): regenerate from the
                // current settings and put their folder first on PATH, so
                // `claude-work` works in bash, zsh, fish, and PowerShell
                // alike without touching shell startup files.
                let path_var = env_map.get("PATH").cloned().unwrap_or_default();
                if let Some(dir) = self.account_command_dir(&path_var) {
                    let entries = std::iter::once(dir.clone()).chain(std::env::split_paths(&path_var).filter(|entry| entry != &dir));
                    if let Ok(joined) = std::env::join_paths(entries) {
                        env_map.insert("PATH".into(), joined.to_string_lossy().into_owned());
                    }
                    env_map.insert(crate::account_commands::COMMANDS_ENV.into(), dir.to_string_lossy().into_owned());
                }
            }
            if command.is_none() {
                let program_name = program.rsplit(['/', '\\']).next().unwrap_or(program);
                if program_name.starts_with("fish") {
                    shell_integration = true;
                    args.push("--init-command".into());
                    args.push(
                        "function __koko_history_preexec --on-event fish_preexec; printf '\\033]133;C\\007'; end; \
                         function __koko_history_postexec --on-event fish_postexec; printf '\\033]133;D;%s\\007' $status; printf '\\033]7;file://%s%s\\007' (hostname) (pwd); end"
                            .into(),
                    );
                }
                // Best-effort shell integration for bash: PS0 marks command
                // start, PROMPT_COMMAND reports the exit code. A user's rc
                // file may replace either; capture then falls back to
                // command text only.
                if program_name.starts_with("bash") {
                    shell_integration = true;
                    env_map.entry("PS0".into()).or_insert_with(|| "\\033]133;C\\007".into());
                    env_map.entry("PROMPT_COMMAND".into()).or_insert_with(|| "printf '\\033]133;D;%s\\007' \"$?\"".into());
                }
                // zsh: point ZDOTDIR at a wrapper that sources the user's own
                // startup files first, then installs preexec/precmd hooks.
                // When the wrapper cannot be written, zsh falls back to
                // command-text-only records.
                if program_name.starts_with("zsh") {
                    match zsh_wrapper_dir() {
                        Ok(dir) => {
                            shell_integration = true;
                            let original = env_map
                                .get("ZDOTDIR")
                                .cloned()
                                .or_else(|| std::env::var("ZDOTDIR").ok())
                                .or_else(|| env_map.get("HOME").cloned())
                                .unwrap_or_default();
                            env_map.insert("KOKO_ZDOTDIR_ORIG".into(), original);
                            env_map.insert("ZDOTDIR".into(), dir.display().to_string());
                        }
                        Err(error) => tracing::debug!(%error, "zsh history wrapper unavailable"),
                    }
                }
                // PowerShell: `-NoExit` with an encoded command runs after
                // the profile, so the wrapper wraps whatever prompt the
                // profile (or a prompt theme) installed instead of
                // replacing it. Encoded form avoids command-line quoting
                // of the script text entirely.
                if is_powershell(program_name) {
                    args.extend(powershell_history_args());
                }
            }
            (args, env_map, shell_integration)
        };
        let build_cmd = |program: &str, args: &[String], env_map: &BTreeMap<String, String>| {
            let mut cmd = CommandBuilder::new(program);
            cmd.args(args);
            cmd.cwd(shell_cwd(&cwd));
            cmd.env_clear();
            for (key, value) in env_map {
                cmd.env(key, value);
            }
            #[cfg(not(windows))]
            if command.is_none() {
                cmd.env("SHELL", program);
            }
            cmd
        };
        let (args, env_map, shell_integration) = prepare(&program);
        let (child, program, shell_integration) = match pair.slave.spawn_command(build_cmd(&program, &args, &env_map)) {
            Ok(child) => (child, program, shell_integration),
            Err(error) if command.is_none() && program != default_shell() => {
                // The chosen shell resolved but would not start: say so in
                // plain words and open the default shell instead of failing.
                let fallback = default_shell();
                tracing::warn!(
                    shell = %program,
                    %error,
                    "the shell set in {SHELL_ENV} could not start; opening the default shell {fallback} instead"
                );
                let (args, env_map, shell_integration) = prepare(&fallback);
                let child = pair
                    .slave
                    .spawn_command(build_cmd(&fallback, &args, &env_map))
                    .with_context(|| format!("spawn terminal command `{fallback}`; check that it exists and PATH is available"))?;
                (child, fallback, shell_integration)
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("spawn terminal command `{program}`; check that it exists and PATH is available"));
            }
        };
        drop(pair.slave);

        // Own the shell's tree before anything else runs: on Windows the
        // shell joins a job now, and anything it already started in the
        // first moments is swept into the same job, so closing this
        // terminal ends all of it. A setup failure never stops the
        // terminal opening; it is logged in plain words instead.
        #[cfg(windows)]
        let job = if own_tree {
            match child.process_id() {
                Some(pid) => windows_job::Job::adopt(pid),
                None => {
                    tracing::warn!(
                        "could not set up process cleanup for this terminal; programs it starts may keep running after it closes"
                    );
                    None
                }
            }
        } else {
            None
        };
        #[cfg(not(windows))]
        let _ = own_tree;

        let mut reader = pair.master.try_clone_reader().context("clone pty reader")?;
        let writer = pair.master.take_writer().context("pty writer")?;
        // The writer thread owns the PTY writer, so a program that stops
        // reading parks only this thread (#2550).
        let input = InputQueue::new(INPUT_QUEUE_MAX_BYTES);
        {
            let input = input.clone();
            std::thread::Builder::new()
                .name(format!("pty-in-{id}"))
                .spawn(move || input.run_writer(writer))
                .context("spawn pty writer thread")?;
        }
        let (events, _) = broadcast::channel(4096, 2 * 1024 * 1024);

        let capture_enabled = command.is_none();
        let terminal = Arc::new(Terminal {
            command,
            capture_enabled,
            capture: Mutex::new(CaptureState::new(cwd.clone(), shell_integration)),
            history: self.history.clone(),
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
            input,
            scrollback: Mutex::new(Scrollback::default()),
            budget: self.budget.clone(),
            events,
            child: Mutex::new(child),
            #[cfg(windows)]
            job,
            last_activity: Mutex::new(Instant::now()),
            exited_at: Mutex::new(None),
            finished: AtomicBool::new(false),
            activity: self.activity.clone(),
            output_notice: Mutex::new((None, 0)),
            closed: AtomicBool::new(false),
            reader_done: AtomicBool::new(false),
            teardown: Mutex::new(()),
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
                            t.capture_output(&chunk);
                            t.note_output(chunk.len());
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
                #[cfg(unix)]
                t.reader_done.store(true, Ordering::SeqCst);
                #[cfg(not(unix))]
                {
                    let code = t.child.lock().unwrap().wait().ok().map(|s| s.exit_code() as i32);
                    // The record stays listed for `EXITED_RETENTION` so clients can
                    // read the exit; the maintenance sweep purges it.
                    t.finish(code);
                }
            })
            .context("spawn pty reader thread")?;

        // Watch the shell process itself, not only output end of file: on
        // Windows the ConPTY pipe stays open after the shell exits, and on
        // unix a background job holding the terminal device does the same.
        let t = terminal.clone();
        std::thread::Builder::new().name(format!("pty-wait-{id}")).spawn(move || t.watch_exit()).context("spawn pty exit watcher")?;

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

    /// Every live terminal's shell, with the thread it belongs to when it has one.
    pub fn all_shell_pids(&self) -> Vec<(Option<ThreadId>, u32)> {
        let terminals: Vec<Arc<Terminal>> = self.terminals.lock().unwrap().values().cloned().collect();
        terminals
            .into_iter()
            .filter_map(|terminal| {
                let thread_id = {
                    let info = terminal.info.lock().unwrap();
                    if !info.alive {
                        return None;
                    }
                    info.thread_id
                };
                terminal.child.lock().unwrap().process_id().map(|pid| (thread_id, pid))
            })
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
        // Closed on purpose: the exit that follows is not announced (#115).
        t.closed.store(true, Ordering::SeqCst);
        // Queued input is dropped, never delivered after a deliberate close,
        // and closing never waits for a writer parked on a full PTY (#2550).
        t.input.close();
        self.budget.unregister(id);
        // Wait out a hangup already in progress so the kill cannot reap the
        // shell and free its session id while leftovers are signalled.
        let _teardown = t.teardown.lock().unwrap();
        t.end_tree();
        Ok(())
    }

    pub async fn shutdown(&self) {
        let all: Vec<_> = self.terminals.lock().unwrap().drain().map(|(_, t)| t).collect();
        for t in all {
            t.closed.store(true, Ordering::SeqCst);
            t.input.close();
            self.budget.unregister(t.info().id);
            let _teardown = t.teardown.lock().unwrap();
            t.end_tree();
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
        // While every client is hidden, teardown is deferred with the rest
        // of terminal polling: no terminal is closed for being hidden.
        if self.polling_paused() {
            return Vec::new();
        }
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
        if self.polling_paused() {
            return 0;
        }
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

    /// Queue input for this terminal's writer thread. Returns once the
    /// bytes are accepted, not once the program reads them; a full queue
    /// refuses the whole frame with an error the caller can show.
    pub fn write(&self, data: &[u8]) -> Result<()> {
        self.touch();
        self.input.push(data)?;
        self.capture_input(data);
        Ok(())
    }

    fn history_sink(&self) -> Option<Arc<dyn CommandHistorySink>> {
        self.history.lock().unwrap().clone()
    }

    /// Record a started command, closing any previous record the shell never
    /// reported an exit for.
    fn record_started(&self, capture: &mut CaptureState, command: String) {
        capture.command_started_at.get_or_insert_with(Instant::now);
        let Some(sink) = self.history_sink() else { return };
        if let Some(previous) = capture.current.take() {
            sink.finished(previous, None);
        }
        let info = self.info.lock().unwrap();
        let started = StartedCommand { terminal_id: info.id, thread_id: info.thread_id, cwd: capture.cwd.clone(), command };
        drop(info);
        capture.current = sink.started(started);
        capture.saw_start = false;
    }

    fn capture_input(&self, data: &[u8]) {
        if !self.capture_enabled {
            return;
        }
        let mut capture = self.capture.lock().unwrap();
        if let Some(command) = capture.feed_input(data) {
            self.record_started(&mut capture, command);
        }
    }

    fn capture_output(&self, data: &[u8]) {
        if !self.capture_enabled {
            return;
        }
        let mut capture = self.capture.lock().unwrap();
        for event in capture.feed_output(data) {
            match event {
                OscEvent::CwdChanged(path) => capture.cwd = path,
                OscEvent::CommandStarted(command) => {
                    if capture.current.is_none()
                        && let Some(command) = command
                    {
                        self.record_started(&mut capture, command);
                    }
                    // Even a command capture could not record (history recall,
                    // completion) has a start: its finish still counts (#115).
                    capture.command_started_at.get_or_insert_with(Instant::now);
                    capture.saw_start = true;
                }
                OscEvent::CommandFinished(code) => {
                    if !capture.require_start || capture.saw_start {
                        if let Some(started) = capture.command_started_at.take() {
                            self.report_activity(
                                TerminalActivityKind::CommandFinished,
                                code,
                                Some(started.elapsed().as_millis() as u64),
                                None,
                            );
                        }
                        if let Some(id) = capture.current.take()
                            && let Some(sink) = self.history_sink()
                        {
                            sink.finished(id, code);
                        }
                    }
                }
            }
        }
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

    /// End the shell and everything it started. On Windows that is the
    /// terminal's job, with the shell kill as the fallback when no job
    /// could be set up. Elsewhere the shell kill is the hangup the exit
    /// watcher already gives leftovers. Already exited is success.
    fn end_tree(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
        let _ = self.child.lock().unwrap().kill();
    }

    /// The shell ended on its own: end what it left running, the way the
    /// Unix exit watcher hangs up the session. Windows only; elsewhere
    /// `watch_exit_unix` owns this.
    fn end_leftovers(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
    }

    /// Record the process exit once: mark the terminal dead, stamp the retention
    /// clock and tell subscribers. Later calls do nothing.
    fn finish(&self, code: Option<i32>) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        // Backstop for the reader reaching end of file before the exit
        // watcher notices the shell is gone: the terminal ended, so what
        // it started ends too. Idempotent with a deliberate close.
        self.end_leftovers();
        // The writer thread ends with the terminal: without this it would
        // wait on the queue forever, holding the PTY writer open past the
        // exit and accepting input nobody will read (#2550).
        self.input.close();
        {
            let mut info = self.info.lock().unwrap();
            info.alive = false;
            info.exit_code = code;
        }
        *self.exited_at.lock().unwrap() = Some(Instant::now());
        // A command still open when the shell exits gets no exit code of its own.
        self.capture.lock().unwrap().command_started_at = None;
        if let Some(id) = self.capture.lock().unwrap().current.take()
            && let Some(sink) = self.history_sink()
        {
            sink.finished(id, None);
        }
        let _ = self.events.send(Arc::new(TerminalEvent::Exited(code)));
        // A program that ended on its own is news (#115); one the user
        // closed, the sweep released, or shutdown killed is not.
        if !self.closed.load(Ordering::SeqCst) {
            self.report_activity(TerminalActivityKind::Exited, code, None, None);
        }
    }

    /// One `terminal.activity` report: the terminal's name and outcome only,
    /// never output text.
    fn report_activity(&self, kind: TerminalActivityKind, exit_code: Option<i32>, duration_ms: Option<u64>, output_bytes: Option<u64>) {
        let info = self.info.lock().unwrap();
        let _ = self.activity.send(TerminalActivityNotification {
            terminal_id: info.id,
            thread_id: info.thread_id,
            title: info.title.clone(),
            kind,
            exit_code,
            duration_ms,
            output_bytes,
        });
    }

    /// Output was written: report it at most once a second, carrying the
    /// bytes since the last report, so clients can tell sustained output
    /// from a short command without receiving the output itself (#115).
    fn note_output(&self, bytes: usize) {
        let now = Instant::now();
        let report = {
            let mut notice = self.output_notice.lock().unwrap();
            notice.1 += bytes as u64;
            match notice.0 {
                Some(at) if now.saturating_duration_since(at) < Duration::from_secs(1) => None,
                _ => {
                    notice.0 = Some(now);
                    Some(std::mem::take(&mut notice.1))
                }
            }
        };
        if let Some(output_bytes) = report {
            self.report_activity(TerminalActivityKind::Output, None, None, Some(output_bytes));
        }
    }

    /// Wait for the process to end, let the reader drain what it wrote, then close the
    /// master so a reader blocked on an open pipe returns, and record the exit.
    fn watch_exit(&self) {
        #[cfg(unix)]
        self.watch_exit_unix();
        #[cfg(not(unix))]
        {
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
            // The shell is gone: end its leftovers now, not after the
            // output drain below. A deliberate close owns its teardown
            // instead and has already ended the tree.
            {
                let _teardown = self.teardown.lock().unwrap();
                if !self.closed.load(Ordering::SeqCst) {
                    self.end_leftovers();
                }
            }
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
    }

    /// Unix exit watching. A background job can hold the terminal device
    /// open after the shell exits, so output end of file may never come:
    /// notice the shell exit itself, hang up what is left in its session,
    /// and record the exit even when a leftover ignores the hangup.
    #[cfg(unix)]
    fn watch_exit_unix(&self) {
        let Some(shell) = self.child.lock().unwrap().process_id() else { return };
        loop {
            if self.finished.load(Ordering::SeqCst) {
                return;
            }
            match shell_exited(shell) {
                Some(true) => {
                    // The shell is still unreaped, so its pid cannot be
                    // reused and no other session can carry its id while
                    // leftovers are signalled. A deliberate close owns its
                    // teardown instead: it set `closed` before taking the
                    // teardown lock to kill, so either it is seen here or
                    // its kill waits for this hangup to finish.
                    let _teardown = self.teardown.lock().unwrap();
                    if !self.closed.load(Ordering::SeqCst) {
                        hangup_session(shell);
                    }
                    break;
                }
                Some(false) => std::thread::sleep(Duration::from_millis(50)),
                // Already reaped, by a deliberate close's kill. Its exit
                // status stays cached on the child, and the close owns the
                // teardown, so there is nothing to hang up here.
                None => break,
            }
        }
        // Let the reader drain what the shell wrote before exiting. A
        // leftover that ignored the hangup can keep writing, so the wait
        // is bounded and the exit is recorded either way.
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut seen = self.last_activity();
        let mut quiet_since = Instant::now();
        loop {
            if self.reader_done.load(Ordering::SeqCst) || self.finished.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
            let activity = self.last_activity();
            if activity != seen {
                seen = activity;
                quiet_since = Instant::now();
            }
            if quiet_since.elapsed() >= Duration::from_millis(150) || Instant::now() >= deadline {
                break;
            }
        }
        let code = self.child.lock().unwrap().wait().ok().map(|s| s.exit_code() as i32);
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

/// Whether the shell has exited, without reaping it: `WNOWAIT` leaves it a
/// zombie, which pins its pid against reuse. `None` when it was already
/// reaped by someone else.
#[cfg(unix)]
fn shell_exited(shell: u32) -> Option<bool> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    // SAFETY: `info` is a zeroed siginfo_t for waitid to fill; the flags
    // only peek at the child's state and never reap it.
    let result = unsafe { libc::waitid(libc::P_PID, shell as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
    if result != 0 {
        return None;
    }
    // SAFETY: waitid filled `info`; with WNOHANG and no exit yet, si_pid is 0.
    Some(unsafe { info.si_pid() } == shell as libc::pid_t)
}

/// Send SIGHUP to every process left in the shell's session, as closing the
/// pane would. The caller keeps the shell unreaped, so the session id
/// cannot have been reused by another session. Processes outside the
/// session are never signalled; one that ignores SIGHUP keeps running.
#[cfg(unix)]
fn hangup_session(shell: u32) {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    for pid in session_pids(shell) {
        if pid <= 1 || pid == shell {
            continue;
        }
        // SAFETY: getsid and kill only query and signal the pid just
        // checked to still belong to the shell's session.
        unsafe {
            if libc::getsid(pid as libc::pid_t) == shell as libc::pid_t {
                libc::kill(pid as libc::pid_t, libc::SIGHUP);
            }
        }
    }
    // No process listing elsewhere: hang up the shell's process group,
    // which is where a job without job control still sits.
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    // SAFETY: a negative pid signals that process group; the shell led it.
    unsafe {
        libc::kill(-(shell as libc::pid_t), libc::SIGHUP);
    }
}

/// The pids currently in the shell's session.
#[cfg(target_os = "linux")]
fn session_pids(shell: u32) -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()))
        // SAFETY: getsid only queries the pid's session.
        .filter(|pid| unsafe { libc::getsid(*pid as libc::pid_t) } == shell as libc::pid_t)
        .collect()
}

/// The pids currently in the shell's session.
#[cfg(target_os = "macos")]
fn session_pids(shell: u32) -> Vec<u32> {
    // SAFETY: a null buffer asks for the number of pids.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0 as libc::pid_t; count as usize + 64];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    // SAFETY: the buffer holds `bytes` bytes of pids.
    let listed = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    if listed <= 0 {
        return Vec::new();
    }
    pids.truncate(listed as usize);
    pids.into_iter()
        .filter_map(|pid| u32::try_from(pid).ok())
        .filter(|pid| *pid > 0)
        // SAFETY: getsid only queries the pid's session.
        .filter(|pid| unsafe { libc::getsid(*pid as libc::pid_t) } == shell as libc::pid_t)
        .collect()
}

/// The descendants of `root` in a `(pid, parent pid, created)` listing.
/// A process created before the root cannot be its descendant, whatever
/// its recorded parent says: that parent id belonged to an earlier
/// process and was reused. Such a process and its whole subtree stay
/// out, so nothing outside the terminal's tree is ever taken in.
#[cfg(any(windows, test))]
fn descendants_of(root: u32, root_created: u64, processes: &[(u32, u32, u64)]) -> Vec<u32> {
    let mut found = Vec::new();
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for &(pid, parent_pid, created) in processes {
            if parent_pid == parent && created >= root_created && seen.insert(pid) {
                found.push(pid);
                frontier.push(pid);
            }
        }
    }
    found
}

/// One job object per Windows terminal, holding the shell and everything
/// it starts, so teardown ends the tree and not just the shell.
///
/// - No `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, matching provider process
///   trees: the daemon exiting without closing terminals (a crash, an
///   update restart that does not shut down) does not hard-kill what a
///   terminal started. An explicit daemon shutdown closes every
///   terminal, and that ends their trees, as it already ended shells.
/// - The shell is not created suspended, because portable-pty gives no
///   handle to resume it. It joins the job right after spawn, and a
///   sweep then takes in anything it already started, repeating until
///   a listing shows every descendant inside. From then on new
///   descendants inherit the job from their parent, so none escapes.
/// - A process in another job (the daemon's own, under a terminal or
///   service host) can still join a nested job on Windows 8 and later.
///   If setup fails anyway, the terminal still opens, the failure is
///   logged in plain words, and closing falls back to killing the shell.
#[cfg(windows)]
mod windows_job {
    use std::collections::HashSet;

    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, TerminateJobObject};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        WaitForSingleObject,
    };

    const SETUP_FAILED: &str = "could not set up process cleanup for this terminal; programs it starts may keep running after it closes";

    pub(super) struct Job(HANDLE);

    // SAFETY: a job handle is a kernel handle; any thread may use or close
    // it, and the job calls used here are safe to make concurrently.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// A new job holding `shell` and everything it has already
        /// started, or `None` when that cannot be set up.
        pub(super) fn adopt(shell: u32) -> Option<Self> {
            // SAFETY: plain Win32 calls. Every handle opened here is
            // closed here or owned by the returned `Job`.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    tracing::warn!(error = %std::io::Error::last_os_error(), "{SETUP_FAILED}");
                    return None;
                }
                let job = Job(handle);
                match assign(&job, shell) {
                    Ok(Some(shell_created)) => job.sweep(shell, shell_created),
                    // The shell is in the job, so what it starts from now
                    // on is covered; without its creation time the sweep
                    // cannot tell its early descendants from a reused
                    // parent id, so it does not guess.
                    Ok(None) => tracing::warn!("{SETUP_FAILED}"),
                    Err(()) => {
                        tracing::warn!("{SETUP_FAILED}");
                        return None;
                    }
                }
                Some(job)
            }
        }

        /// Take in descendants spawned before the shell joined the job.
        /// Repeats until a listing shows none outside: a descendant that
        /// was outside at one listing could start a child before joining,
        /// and the next listing finds that child by its parent. Once a
        /// listing is clean, every later descendant is born inside.
        fn sweep(&self, shell: u32, shell_created: u64) {
            let mut inside: HashSet<u32> = HashSet::from([shell]);
            let mut refused: HashSet<u32> = HashSet::new();
            for _ in 0..50 {
                let Some(processes) = snapshot() else {
                    tracing::warn!("{SETUP_FAILED}");
                    return;
                };
                let pending: Vec<u32> = super::descendants_of(shell, shell_created, &processes)
                    .into_iter()
                    .filter(|pid| !inside.contains(pid) && !refused.contains(pid))
                    .collect();
                if pending.is_empty() {
                    return;
                }
                for pid in pending {
                    // SAFETY: `assign` opens and closes its own handle.
                    match unsafe { assign(self, pid) } {
                        Ok(_) => {
                            inside.insert(pid);
                        }
                        // Already exited is success, not an escape.
                        Err(()) if !running(pid) => {
                            inside.insert(pid);
                        }
                        Err(()) => {
                            tracing::warn!(pid, "{SETUP_FAILED}");
                            refused.insert(pid);
                        }
                    }
                }
            }
            tracing::warn!("{SETUP_FAILED}");
        }

        /// End every process in the job. Already exited, or a teardown
        /// racing a deliberate close, is success rather than an error.
        pub(super) fn terminate(&self) {
            // SAFETY: `self.0` is a live job handle.
            let ended = unsafe { TerminateJobObject(self.0, 1) } != 0;
            if !ended {
                tracing::debug!(error = %std::io::Error::last_os_error(), "could not end a terminal process tree");
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: the handle is owned and closed once. Without
            // kill-on-close this never ends a process by itself.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// Put `pid` in the job; its creation time when it can be read.
    ///
    /// # Safety
    /// `job` must hold a live job handle.
    unsafe fn assign(job: &Job, pid: u32) -> Result<Option<u64>, ()> {
        // SAFETY: the process handle opened here is closed here.
        unsafe {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err(());
            }
            let created = created_at(process);
            // Born inside the job already, from a parent that joined
            // before it started: that is covered, not a failure.
            let mut in_job = 0;
            if IsProcessInJob(process, job.0, &mut in_job) != 0 && in_job != 0 {
                CloseHandle(process);
                return Ok(created);
            }
            let assigned = AssignProcessToJobObject(job.0, process) != 0;
            CloseHandle(process);
            if assigned { Ok(created) } else { Err(()) }
        }
    }

    /// Whether `pid` still runs. A process that cannot be opened is gone
    /// for teardown purposes; one that can is checked by its handle.
    fn running(pid: u32) -> bool {
        // SAFETY: the handle opened here is closed here.
        unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if process.is_null() {
                return false;
            }
            let alive = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
            CloseHandle(process);
            alive
        }
    }

    /// When the process behind `process` was created, in FILETIME units.
    ///
    /// # Safety
    /// `process` must be a live process handle with query access.
    unsafe fn created_at(process: HANDLE) -> Option<u64> {
        let mut created: FILETIME = unsafe { std::mem::zeroed() };
        let mut rest: FILETIME = unsafe { std::mem::zeroed() };
        // SAFETY: the buffers are zeroed FILETIMEs of the size expected.
        let ok = unsafe { GetProcessTimes(process, &mut created, &mut rest, &mut rest, &mut rest) } != 0;
        ok.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }

    /// Every process as `(pid, parent pid, created)`. A process whose
    /// creation time cannot be read counts as created at zero, so it is
    /// never taken for a descendant of a terminal shell.
    fn snapshot() -> Option<Vec<(u32, u32, u64)>> {
        // SAFETY: the snapshot handle is closed here; the entry buffer is
        // zeroed with its size set, as the ToolHelp calls require.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return None;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut processes = Vec::new();
            let mut more = Process32FirstW(snap, &mut entry) != 0;
            while more {
                let created = {
                    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                    if process.is_null() {
                        0
                    } else {
                        let created = created_at(process).unwrap_or(0);
                        CloseHandle(process);
                        created
                    }
                };
                processes.push((entry.th32ProcessID, entry.th32ParentProcessID, created));
                more = Process32NextW(snap, &mut entry) != 0;
            }
            CloseHandle(snap);
            Some(processes)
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
            && !koko_protocol::process::is_stripped_spawn_env(key)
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

/// Whether a program name is PowerShell (`powershell.exe` on Windows,
/// `pwsh` for the cross-platform build), case-insensitively: Windows paths
/// are not reliably lower-case.
fn is_powershell(program_name: &str) -> bool {
    let name = program_name.to_ascii_lowercase();
    name.starts_with("powershell") || name.starts_with("pwsh")
}

/// The prompt wrapper installed in PowerShell terminals for command history
/// (#113). It runs after the user's profile, captures the prompt function
/// the profile installed, and replaces it with one that first reports the
/// previous command's exit code (`133;D`) and the working directory
/// (OSC 7), then calls the captured prompt, so prompt themes keep working.
///
/// - A finish is reported only when the history id moved, so the first
///   prompt and empty Enters report nothing, and a command typed while the
///   profile was still loading still gets its exit code.
/// - The code is 0 on success; on failure it is `$LASTEXITCODE` for a
///   native program, or 1 when the failure was a PowerShell error (whose
///   error record carries this command's history id), so a stale
///   `$LASTEXITCODE` from an earlier program is never reported.
/// - `$?` is restored before the captured prompt runs, so a theme that
///   reads it still sees the user's last command, not the wrapper.
/// - Every step is guarded: a wrapper failure leaves a plain working
///   prompt and history falls back to command text only. UNC and
///   non-filesystem locations skip the OSC 7 report.
const POWERSHELL_HISTORY_SCRIPT: &str = r#"
try {
  if ($null -eq (Get-Variable -Name __koko_history_wrapped -Scope Global -ValueOnly -ErrorAction SilentlyContinue)) {
    $global:__koko_history_wrapped = $true
    $__koko_prompt_item = Get-Item -Path function:prompt -ErrorAction SilentlyContinue
    $global:__koko_orig_prompt = if ($null -ne $__koko_prompt_item) { $__koko_prompt_item.ScriptBlock } else { $null }
    $global:__koko_last_history_id = -1
    $__koko_history = Get-History -Count 1
    if ($null -ne $__koko_history) { $global:__koko_last_history_id = $__koko_history.Id }
    function global:prompt {
      $__koko_ok = $?
      try {
        $__koko_history = Get-History -Count 1
        if ($null -ne $__koko_history -and $__koko_history.Id -ne $global:__koko_last_history_id) {
          $global:__koko_last_history_id = $__koko_history.Id
          $__koko_code = 0
          if (-not $__koko_ok) {
            $__koko_code = 1
            $__koko_last = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
            $__koko_ps_error = $Error.Count -gt 0 -and $null -ne $Error[0].InvocationInfo -and $Error[0].InvocationInfo.HistoryId -eq $__koko_history.Id
            if (-not $__koko_ps_error -and $null -ne $__koko_last -and $__koko_last -ne 0) { $__koko_code = $__koko_last }
          }
          [Console]::Write("$([char]27)]133;D;$__koko_code$([char]7)")
        }
        $__koko_path = $executionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath
        if ($__koko_path -match '^[A-Za-z]:\\') {
          $__koko_parts = $__koko_path -split '\\' | ForEach-Object { if ($_ -match '^[A-Za-z]:$') { $_ } else { [uri]::EscapeDataString($_) } }
          [Console]::Write("$([char]27)]7;file://localhost/$($__koko_parts -join '/')$([char]7)")
        } elseif ($__koko_path.StartsWith('/')) {
          $__koko_parts = $__koko_path -split '/' | ForEach-Object { [uri]::EscapeDataString($_) }
          [Console]::Write("$([char]27)]7;file://localhost$($__koko_parts -join '/')$([char]7)")
        }
      } catch {}
      if (-not $__koko_ok) { Write-Error '' -ErrorAction Ignore } else { $__koko_ok = $true }
      if ($null -ne $global:__koko_orig_prompt) { return & $global:__koko_orig_prompt }
      return "PS $($executionContext.SessionState.Path.CurrentLocation)> "
    }
  }
} catch {}
"#;

/// Arguments that keep PowerShell interactive after installing the history
/// prompt wrapper. The script travels encoded (UTF-16LE base64, the form
/// `-EncodedCommand` expects) so no command-line quoting touches it.
fn powershell_history_args() -> Vec<String> {
    use base64::Engine;
    let bytes: Vec<u8> = POWERSHELL_HISTORY_SCRIPT.encode_utf16().flat_map(u16::to_le_bytes).collect();
    vec!["-NoExit".into(), "-EncodedCommand".into(), base64::engine::general_purpose::STANDARD.encode(bytes)]
}

/// The zsh wrapper directory for command-history hooks (#113), written once
/// per daemon process. Each startup file sources the user's own file of the
/// same name from `KOKO_ZDOTDIR_ORIG`; `.zshrc` then installs preexec/precmd
/// hooks that report command start, exit code, and cwd. A user's `.zshenv`
/// that re-points ZDOTDIR keeps full control and simply skips the hooks.
fn zsh_wrapper_dir() -> Result<std::path::PathBuf> {
    static DIR: std::sync::OnceLock<Result<std::path::PathBuf, String>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("koko-zsh-history-{}", std::process::id()));
        let write = |name: &str, body: &str| std::fs::write(dir.join(name), body);
        let result = std::fs::create_dir_all(&dir).and_then(|()| {
            write(".zshenv", "[ -f \"$KOKO_ZDOTDIR_ORIG/.zshenv\" ] && source \"$KOKO_ZDOTDIR_ORIG/.zshenv\"\n")?;
            write(".zprofile", "[ -f \"$KOKO_ZDOTDIR_ORIG/.zprofile\" ] && source \"$KOKO_ZDOTDIR_ORIG/.zprofile\"\n")?;
            write(".zlogin", "[ -f \"$KOKO_ZDOTDIR_ORIG/.zlogin\" ] && source \"$KOKO_ZDOTDIR_ORIG/.zlogin\"\n")?;
            write(
                ".zshrc",
                "[ -f \"$KOKO_ZDOTDIR_ORIG/.zshrc\" ] && source \"$KOKO_ZDOTDIR_ORIG/.zshrc\"\n\
                 __koko_history_preexec() { printf '\\033]133;C\\007' }\n\
                 __koko_history_precmd() { local s=$?; printf '\\033]133;D;%s\\007' \"$s\"; printf '\\033]7;file://%s%s\\007' \"$HOST\" \"$PWD\" }\n\
                 autoload -Uz add-zsh-hook 2>/dev/null && { add-zsh-hook preexec __koko_history_preexec; add-zsh-hook precmd __koko_history_precmd }\n",
            )
        });
        result.map(|()| dir).map_err(|error| error.to_string())
    })
    .clone()
    .map_err(|error| anyhow!(error))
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
            ("Koko_Data_Dir".into(), "/fake".into()),
            ("Node_Options".into(), "--require hook".into()),
            ("LD_PRELOAD".into(), "hook.so".into()),
            ("Dyld_Insert_Libraries".into(), "hook.dylib".into()),
            ("KOKO_CURSOR_SDK_DIR".into(), "/tmp/cursor-sdk".into()),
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
        // Control-plane and injection-hook overrides never reach a terminal, in any casing,
        // matching the provider spawn builder. The scoped Cursor variable still passes.
        for key in ["Koko_Data_Dir", "Node_Options", "LD_PRELOAD", "Dyld_Insert_Libraries"] {
            assert!(!env.contains_key(key), "{key} must not reach the terminal");
        }
        assert_eq!(env["KOKO_CURSOR_SDK_DIR"], "/tmp/cursor-sdk");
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
                true,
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
            .create_impl(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                None,
                &Default::default(),
                Some("/bin/sh".into()),
                true,
            )
            .unwrap();
        assert_eq!(terminal.info().title, "sh");
        terminal.write(b"echo override-shell-works\n").unwrap();
        assert!(wait_until(|| {
            let (_, bytes) = terminal.subscribe_output(true);
            String::from_utf8_lossy(&bytes).contains("override-shell-works")
        }));
        manager.close(terminal.info().id).unwrap();
    }

    #[cfg(any(unix, windows))]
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

    #[test]
    fn polling_pauses_only_when_every_open_connection_is_hidden() {
        let manager = TerminalManager::default();
        let desktop = Uuid::now_v7();
        let phone = Uuid::now_v7();
        let silent = Uuid::now_v7();

        // No connections: polling runs, as it did before votes existed.
        assert!(!manager.polling_paused());
        // A connection that never reports counts as visible.
        manager.connection_opened(silent);
        manager.connection_opened(phone);
        assert_eq!(manager.set_connection_visibility(phone, false), (false, false), "the silent client keeps polling running");
        assert!(!manager.polling_paused());
        // The silent client leaving leaves only the hidden phone: paused.
        assert!(!manager.connection_closed(silent), "closing into a pause is not a resume");
        assert!(manager.polling_paused());
        // One visible client among hidden ones keeps polling running.
        manager.connection_opened(desktop);
        assert!(!manager.polling_paused(), "a fresh connection starts visible");
        assert_eq!(manager.set_connection_visibility(desktop, false), (true, false));
        assert_eq!(manager.set_connection_visibility(desktop, true), (false, true), "becoming visible resumes");
        // All hidden again, then the last hidden client closes: resumed,
        // and with nobody connected polling simply runs.
        assert_eq!(manager.set_connection_visibility(desktop, false), (true, false));
        assert!(!manager.connection_closed(desktop), "the phone is still hidden");
        assert!(manager.polling_paused());
        assert!(manager.connection_closed(phone), "closing the last hidden client resumes");
        assert!(!manager.polling_paused());
        // A reconnect starts visible even if the same client hid before.
        manager.connection_opened(phone);
        assert!(!manager.polling_paused());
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

        // While every client is hidden, teardown is deferred with polling:
        // no terminal is closed for being hidden. Visible again, it releases.
        let hidden_client = Uuid::now_v7();
        manager.connection_opened(hidden_client);
        assert_eq!(manager.set_connection_visibility(hidden_client, false), (true, false));
        assert!(manager.release_idle(Some(Duration::from_secs(60))).is_empty());
        assert!(manager.get(terminal.info().id).is_some());
        assert_eq!(manager.set_connection_visibility(hidden_client, true), (false, true));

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

    /// A writer the test holds shut until it releases the gate, so the
    /// queue behind it fills exactly as it does behind a program that is
    /// not reading.
    struct GatedWriter {
        gate: std::sync::mpsc::Receiver<()>,
        written: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for GatedWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let _ = self.gate.recv();
            self.written.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn input_queue_refuses_whole_frames_past_its_bound_and_delivers_in_order() {
        let (gate_tx, gate_rx) = std::sync::mpsc::channel();
        let written = Arc::new(Mutex::new(Vec::new()));
        let queue = InputQueue::new(16);
        let writer = GatedWriter { gate: gate_rx, written: written.clone() };
        let drain = {
            let queue = queue.clone();
            std::thread::spawn(move || queue.run_writer(Box::new(writer)))
        };
        queue.push(b"0123456789").unwrap();
        // The next frame would pass the bound: refused whole, Enter and all,
        // never queued in part.
        assert!(queue.push(b"abcdef\r").is_err());
        assert!(queue.push(b"abcde").is_ok(), "a frame that fits the bound is still accepted");
        // Release the writer chunk by chunk; bytes land in queue order.
        gate_tx.send(()).unwrap();
        gate_tx.send(()).unwrap();
        assert!(wait_until(|| written.lock().unwrap().as_slice() == b"0123456789abcde"));
        queue.close();
        drain.join().unwrap();
        assert!(queue.push(b"x").is_err(), "a closed queue refuses new input");
    }

    #[test]
    fn input_queue_surfaces_a_write_failure_on_the_next_input() {
        struct BrokenWriter;
        impl Write for BrokenWriter {
            fn write(&mut self, _data: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pty gone"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let queue = InputQueue::new(1024);
        let drain = {
            let queue = queue.clone();
            std::thread::spawn(move || queue.run_writer(Box::new(BrokenWriter)))
        };
        queue.push(b"echo hi\r").unwrap();
        drain.join().unwrap();
        let error = queue.push(b"echo again\r").unwrap_err().to_string();
        assert!(error.contains("pty gone"), "the failure is named, got: {error}");
    }

    /// #2550: a paste into a terminal whose program never reads stdin used
    /// to park the shared input lane, freezing typing in every other
    /// terminal. Now it queues on that terminal alone.
    #[cfg(unix)]
    #[test]
    fn a_paste_into_a_terminal_that_is_not_reading_leaves_other_terminals_responsive() {
        let manager = TerminalManager::default();
        let cwd = std::env::temp_dir().display().to_string();
        let blocked = manager
            .create(None, None, cwd.clone(), 80, 24, Some(vec!["/bin/sh".into(), "-c".into(), "stty raw -echo; sleep 30".into()]))
            .unwrap();
        let other = manager.create(None, None, cwd, 80, 24, Some(vec!["/bin/sh".into()])).unwrap();
        // Well over the PTY buffer, in paste sized frames: every frame is
        // answered at once instead of waiting for the sleep to read.
        let frame = vec![b'x'; 32 * 1024];
        for _ in 0..6 {
            blocked.write(&frame).unwrap();
        }
        // Past the queue bound the frame is refused whole with a clear error.
        let refused = (0..4).find_map(|_| blocked.write(&frame).err());
        let refused = refused.expect("input past the queue bound must be refused").to_string();
        assert!(refused.contains("not reading"), "the refusal names the cause, got: {refused}");
        // The second terminal still takes typing and runs it.
        other.write(b"echo other-terminal-works\n").unwrap();
        assert!(
            wait_until(|| {
                let (_, bytes) = other.subscribe_output(true);
                String::from_utf8_lossy(&bytes).contains("other-terminal-works")
            }),
            "the second terminal stopped answering behind the blocked paste"
        );
        // Closing the blocked terminal completes promptly with input queued.
        let started = Instant::now();
        manager.close(blocked.info().id).unwrap();
        assert!(started.elapsed() < Duration::from_secs(2), "closing a blocked terminal waited {:?}", started.elapsed());
        manager.close(other.info().id).unwrap();
    }

    /// Queued bytes are delivered in order once the program starts reading.
    #[cfg(unix)]
    #[test]
    fn queued_input_is_delivered_in_order_once_the_program_reads() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "stty raw -echo; sleep 1; cat".into()]),
            )
            .unwrap();
        let mut paste = b"0123456789".repeat(4096);
        paste.extend_from_slice(b"queued-tail-marker");
        terminal.write(&paste).unwrap();
        assert!(
            wait_until(|| {
                let (_, bytes) = terminal.subscribe_output(true);
                String::from_utf8_lossy(&bytes).contains("queued-tail-marker")
            }),
            "queued input never reached the program once it read"
        );
        let (_, bytes) = terminal.subscribe_output(true);
        let text = String::from_utf8_lossy(&bytes);
        let marker = text.find("queued-tail-marker").unwrap();
        assert!(text[..marker].ends_with("0123456789"), "queued bytes arrived out of order");
        manager.close(terminal.info().id).unwrap();
    }

    /// Input after a natural exit is refused, and the writer thread is
    /// released instead of waiting on the queue forever (#2550).
    #[cfg(unix)]
    #[test]
    fn input_after_a_natural_exit_is_refused() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "exit 0".into()]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "the shell never exited");
        let error = terminal.write(b"echo late\n").unwrap_err().to_string();
        assert!(error.contains("closed"), "input after exit names the close, got: {error}");
        manager.close(terminal.info().id).unwrap();
    }

    #[test]
    fn input_capture_reconstructs_typed_lines_and_skips_untrusted_edits() {
        let mut capture = CaptureState::new("/work".into(), false);
        assert_eq!(capture.feed_input(b"cargo builx\x7fd\r"), Some("cargo build".into()));
        // Ctrl-C cancels; nothing is recorded.
        assert_eq!(capture.feed_input(b"rm -rf /\x03\r"), None);
        // History recall (Up) edits the line in ways capture cannot model.
        assert_eq!(capture.feed_input(b"\x1b[A\r"), None);
        // Tab completion likewise.
        assert_eq!(capture.feed_input(b"git che\t\r"), None);
        // Ctrl-W deletes a word; Ctrl-U clears and restores trust.
        assert_eq!(capture.feed_input(b"git statsu\x17status\r"), Some("git status".into()));
        assert_eq!(capture.feed_input(b"junk\x15make test\r"), Some("make test".into()));
        // Bracketed paste stays trusted.
        assert_eq!(capture.feed_input(b"\x1b[200~echo pasted\x1b[201~\r"), Some("echo pasted".into()));
        // Empty and whitespace-only lines record nothing.
        assert_eq!(capture.feed_input(b"   \r"), None);
    }

    #[test]
    fn input_capture_caps_a_long_line_inside_a_character() {
        let mut capture = CaptureState::new("/work".into(), false);
        // Byte 8192 falls inside the two-byte character, so cutting there
        // must back up to its start instead of panicking.
        let mut line = "a".repeat(8191);
        line.push('é');
        line.push_str("more\r");
        assert_eq!(capture.feed_input(line.as_bytes()), None);
        // Capture keeps working on the next line.
        assert_eq!(capture.feed_input(b"git status\r"), Some("git status".into()));
    }

    #[test]
    fn osc_markers_report_exit_codes_and_cwd_across_chunks() {
        let mut capture = CaptureState::new("/work".into(), false);
        let mut events = capture.feed_output(b"\x1b]133;C\x07output");
        assert!(matches!(events.pop(), Some(OscEvent::CommandStarted(None))));
        events = capture.feed_output(b"\x1b]133;D;10");
        assert!(events.is_empty(), "a split marker waits for its terminator");
        events = capture.feed_output(b"1\x07\x1b]7;file://host/work/my%20proj\x1b\\");
        assert!(matches!(events.first(), Some(OscEvent::CommandFinished(Some(101)))));
        assert!(matches!(events.get(1), Some(OscEvent::CwdChanged(path)) if path == "/work/my proj"));
        events = capture.feed_output(b"\x1b]133;C;make test\x07");
        assert!(matches!(events.pop(), Some(OscEvent::CommandStarted(Some(cmd))) if cmd == "make test"));
    }

    #[test]
    fn the_zsh_wrapper_sources_the_users_files_and_installs_hooks() {
        let dir = zsh_wrapper_dir().unwrap();
        let rc = std::fs::read_to_string(dir.join(".zshrc")).unwrap();
        assert!(rc.contains("source \"$KOKO_ZDOTDIR_ORIG/.zshrc\""), "{rc}");
        assert!(rc.contains("133;D;"), "{rc}");
        assert!(rc.contains("add-zsh-hook precmd"), "{rc}");
        for name in [".zshenv", ".zprofile", ".zlogin"] {
            let body = std::fs::read_to_string(dir.join(name)).unwrap();
            assert!(body.contains(&format!("source \"$KOKO_ZDOTDIR_ORIG/{name}\"")), "{name}: {body}");
        }
    }

    #[test]
    fn powershell_terminals_get_a_prompt_wrapper_for_exit_codes() {
        for name in ["powershell.exe", "PowerShell.exe", "pwsh", "pwsh.exe"] {
            assert!(is_powershell(name), "{name}");
        }
        for name in ["cmd.exe", "bash", "zsh", "fish"] {
            assert!(!is_powershell(name), "{name}");
        }
        let args = powershell_history_args();
        assert_eq!(args[..2], ["-NoExit", "-EncodedCommand"]);
        // The encoded form round-trips to the wrapper script.
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(&args[2]).unwrap();
        let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
        let script = String::from_utf16(&units).unwrap();
        assert_eq!(script, POWERSHELL_HISTORY_SCRIPT);
        // The wrapper wraps the profile's prompt instead of replacing it,
        // reports finishes only for a new history entry, distinguishes a
        // PowerShell error from a native exit code, and restores `$?`
        // before the captured prompt runs.
        for needle in [
            "__koko_orig_prompt",
            "Get-History -Count 1",
            "__koko_last_history_id",
            "]133;D;",
            "]7;file://localhost/",
            "HistoryId -eq $__koko_history.Id",
            "Write-Error '' -ErrorAction Ignore",
            "return & $global:__koko_orig_prompt",
        ] {
            assert!(script.contains(needle), "missing {needle} in {script}");
        }
    }

    #[test]
    fn osc7_windows_drive_paths_record_the_plain_drive_form() {
        let mut capture = CaptureState::new("C:/work".into(), false);
        let events = capture.feed_output(b"\x1b]7;file://localhost/C:/work/my%20proj\x07");
        assert!(matches!(events.first(), Some(OscEvent::CwdChanged(path)) if path == "C:/work/my proj"));
        // A Unix path keeps its leading slash.
        let events = capture.feed_output(b"\x1b]7;file://host/work/proj\x07");
        assert!(matches!(events.first(), Some(OscEvent::CwdChanged(path)) if path == "/work/proj"));
    }

    #[test]
    fn masking_covers_assignments_flags_urls_and_credential_prefixes() {
        let (masked, secret) = mask_command("API_TOKEN=abc123 make deploy");
        assert!(secret && masked == "API_TOKEN=•••• make deploy", "{masked}");
        let (masked, secret) = mask_command("curl --token hunter2 https://user:p4ss@example.test/x");
        assert!(secret && !masked.contains("hunter2") && !masked.contains("p4ss"), "{masked}");
        let (masked, secret) = mask_command("export GH=ghp_1234567890abcdef");
        assert!(secret && !masked.contains("ghp_"), "{masked}");
        let (masked, secret) = mask_command("cargo test --release");
        assert!(!secret && masked == "cargo test --release", "{masked}");
        let (masked, secret) = mask_command("PASSWORD=\"two words\" ./run.sh");
        assert!(secret && masked == "PASSWORD=\"••••\" ./run.sh", "{masked}");
    }

    #[test]
    fn secret_like_commands_are_stored_masked_only() {
        let store = Store::open_in_memory().unwrap();
        let sink = StoreCommandHistory::new(store.clone());
        let id = sink
            .started(StartedCommand {
                terminal_id: Uuid::now_v7(),
                thread_id: None,
                cwd: "/work".into(),
                command: "API_TOKEN=sample-value make".into(),
            })
            .unwrap();
        let row = store.command_history_get(id).unwrap().unwrap();
        assert!(row.secret_like);
        assert_eq!(row.command, row.display_command);
        assert!(!row.command.contains("sample-value"), "{}", row.command);
        assert!(store.command_history_search("sample-value", None, false, None, 10).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn typed_commands_are_recorded_with_their_osc_exit_code() {
        #[derive(Default)]
        struct Sink {
            started: Mutex<Vec<StartedCommand>>,
            finished: Mutex<Vec<(i64, Option<i32>)>>,
        }
        impl CommandHistorySink for Sink {
            fn started(&self, command: StartedCommand) -> Option<i64> {
                self.started.lock().unwrap().push(command);
                Some(7)
            }
            fn finished(&self, id: i64, exit_code: Option<i32>) {
                self.finished.lock().unwrap().push((id, exit_code));
            }
        }
        let manager = TerminalManager::default();
        let sink = Arc::new(Sink::default());
        manager.set_history_sink(sink.clone());
        let terminal = manager.create(None, None, std::env::temp_dir().display().to_string(), 80, 24, None).unwrap();
        terminal.write(b"printf 'x\\033]133;D;3\\007'\n").unwrap();
        assert!(wait_until(|| !sink.finished.lock().unwrap().is_empty()), "the OSC exit never landed");
        let started = sink.started.lock().unwrap();
        assert_eq!(started.len(), 1);
        assert!(started[0].command.contains("printf"), "{:?}", started[0].command);
        assert_eq!(sink.finished.lock().unwrap().as_slice(), [(7, Some(3))]);
        manager.close(terminal.info().id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn activity_reports_output_and_a_program_that_exited_on_its_own() {
        let manager = TerminalManager::default();
        let mut activity = manager.subscribe_activity();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "printf hello; exit 4".into()]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "command did not exit");
        let mut kinds = Vec::new();
        while let Ok(report) = activity.try_recv() {
            assert_eq!(report.terminal_id, terminal.info().id);
            kinds.push((report.kind, report.exit_code, report.output_bytes));
        }
        assert!(
            kinds.iter().any(|(kind, _, bytes)| *kind == TerminalActivityKind::Output && bytes.is_some_and(|bytes| bytes >= 5)),
            "no output heartbeat in {kinds:?}"
        );
        assert_eq!(kinds.iter().filter(|(kind, _, _)| *kind == TerminalActivityKind::Exited).count(), 1, "one exit report in {kinds:?}");
        assert!(kinds.iter().any(|(kind, code, _)| *kind == TerminalActivityKind::Exited && *code == Some(4)));
    }

    #[cfg(unix)]
    #[test]
    fn activity_never_reports_a_terminal_the_user_closed() {
        let manager = TerminalManager::default();
        let mut activity = manager.subscribe_activity();
        let terminal =
            manager.create(None, None, std::env::temp_dir().display().to_string(), 80, 24, Some(vec!["/bin/sh".into()])).unwrap();
        manager.close(terminal.info().id).unwrap();
        assert!(wait_until(|| !terminal.info().alive), "closed shell did not exit");
        while let Ok(report) = activity.try_recv() {
            assert_ne!(report.kind, TerminalActivityKind::Exited, "a user-closed terminal announced its exit");
        }
    }

    #[cfg(unix)]
    #[test]
    fn activity_reports_a_finished_shell_command_with_its_exit_code() {
        let manager = TerminalManager::default();
        let mut activity = manager.subscribe_activity();
        let terminal = manager.create(None, None, std::env::temp_dir().display().to_string(), 80, 24, None).unwrap();
        terminal.write(b"printf 'x\\033]133;D;3\\007'\n").unwrap();
        let mut finished = None;
        let deadline = Instant::now() + Duration::from_secs(10);
        while finished.is_none() && Instant::now() < deadline {
            while let Ok(report) = activity.try_recv() {
                if report.kind == TerminalActivityKind::CommandFinished {
                    finished = Some(report);
                }
            }
            if finished.is_none() {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        assert!(finished.is_some(), "the OSC command finish never reported");
        let finished = finished.unwrap();
        assert_eq!(finished.exit_code, Some(3));
        assert!(finished.duration_ms.is_some(), "the report carries how long the command ran");
        manager.close(terminal.info().id).unwrap();
    }

    #[cfg(unix)]
    fn process_alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks whether the process exists.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    /// A shell whose background job outlives it, under job control (`-m`) so
    /// the job sits in its own process group holding the terminal device,
    /// as in an interactive shell. Returns the terminal and the job pid.
    #[cfg(unix)]
    fn shell_exiting_over_background_job(manager: &TerminalManager, script: &str, exit_code: i32) -> (Arc<Terminal>, u32) {
        let pid_file = std::env::temp_dir().join(format!("koko-terminal-job-{}", Uuid::now_v7()));
        let script = format!("{script} echo $! > {}; exit {exit_code}", pid_file.display());
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-m".into(), "-c".into(), script]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "terminal stayed alive after its shell exited");
        assert_eq!(terminal.info().exit_code, Some(exit_code));
        let job: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let _ = std::fs::remove_file(&pid_file);
        (terminal, job)
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_exiting_over_a_background_job_is_marked_exited_and_hangs_the_job_up() {
        let manager = TerminalManager::default();
        let (_terminal, job) = shell_exiting_over_background_job(&manager, "sleep 30 &", 7);
        assert!(wait_until(|| !process_alive(job)), "background job {job} survived the shell exit");
    }

    #[cfg(unix)]
    #[test]
    fn a_background_job_that_ignores_hangup_does_not_keep_the_terminal_alive() {
        let manager = TerminalManager::default();
        let (_terminal, job) = shell_exiting_over_background_job(&manager, "trap '' HUP; sleep 30 &", 5);
        // The terminal is already marked exited above; the job may keep
        // running, but only until this test cleans it up.
        assert!(process_alive(job), "hangup-ignoring job {job} should still run");
        // SAFETY: the job is this test's own sleep, started above.
        unsafe { libc::kill(job as libc::pid_t, libc::SIGKILL) };
        assert!(wait_until(|| !process_alive(job)), "job {job} did not die on cleanup");
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_exiting_with_no_jobs_keeps_its_final_output_and_exit_code() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "printf final-output; exit 3".into()]),
            )
            .unwrap();
        assert!(wait_until(|| !terminal.info().alive), "command did not exit");
        assert_eq!(terminal.info().exit_code, Some(3));
        let (_, bytes) = terminal.subscribe_output(true);
        assert!(String::from_utf8_lossy(&bytes).contains("final-output"), "final output lost: {:?}", String::from_utf8_lossy(&bytes));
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

    #[test]
    fn descendant_selection_stays_inside_the_shell_tree() {
        // (pid, parent pid, created). The shell is 10, created at 100.
        let processes = [
            (10, 1, 100),
            (11, 10, 100),
            (12, 11, 101),
            (13, 1, 101),
            // Created before the shell: its recorded parent id was reused,
            // so it and its child stay out however new the child is.
            (14, 10, 50),
            (15, 14, 150),
            // A parent cycle and a self-parent never join the tree.
            (16, 17, 101),
            (17, 16, 101),
            (18, 18, 101),
        ];
        let mut found = descendants_of(10, 100, &processes);
        found.sort_unstable();
        assert_eq!(found, [11, 12]);
    }

    /// The `ping -t` child of `parent`, found by its recorded parent id.
    /// Independent of the job under test, as in the provider tree tests.
    #[cfg(windows)]
    fn ping_child(parent: u32) -> u32 {
        let query = format!(
            "Get-CimInstance Win32_Process -Filter 'ParentProcessId={parent}' | Where-Object {{ $_.CommandLine -like '*ping*-t*' }} | Select-Object -First 1 -ExpandProperty ProcessId"
        );
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let output = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &query])
                .output()
                .expect("powershell");
            if let Ok(pid) = String::from_utf8_lossy(&output.stdout).trim().parse::<u32>() {
                return pid;
            }
            assert!(Instant::now() < deadline, "terminal {parent} never started its child");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    #[cfg(windows)]
    fn process_running(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject};
        // SAFETY: the handle opened here is closed here.
        unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if process.is_null() {
                return false;
            }
            let running = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
            CloseHandle(process);
            running
        }
    }

    #[cfg(windows)]
    fn kill_process(pid: u32) {
        let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/F"]).output();
    }

    /// A terminal whose command starts a long-running child at once, in
    /// the first moments after spawn, then keeps running itself.
    #[cfg(windows)]
    fn terminal_with_child(manager: &TerminalManager) -> (Arc<Terminal>, u32) {
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["cmd".into(), "/d".into(), "/c".into(), "start /b ping -t 127.0.0.1 >nul & ping -t 127.0.0.1 >nul".into()]),
            )
            .unwrap();
        let shell = terminal.child.lock().unwrap().process_id().expect("shell pid");
        let child = ping_child(shell);
        (terminal, child)
    }

    #[cfg(windows)]
    #[test]
    fn closing_a_windows_terminal_ends_what_it_started() {
        let manager = TerminalManager::default();
        let (terminal, child) = terminal_with_child(&manager);
        assert!(process_running(child), "child should run before the close");
        manager.close(terminal.info().id).unwrap();
        if !wait_until(|| !process_running(child)) {
            kill_process(child);
            panic!("child {child} survived closing its terminal");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_shell_exiting_on_its_own_ends_what_it_started() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create(
                None,
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                Some(vec!["cmd".into(), "/d".into(), "/c".into(), "start /b ping -t 127.0.0.1 >nul & ping -n 3 127.0.0.1 >nul".into()]),
            )
            .unwrap();
        let shell = terminal.child.lock().unwrap().process_id().expect("shell pid");
        let child = ping_child(shell);
        assert!(wait_until(|| !terminal.info().alive), "terminal stayed alive after its shell exited");
        if !wait_until(|| !process_running(child)) {
            kill_process(child);
            panic!("child {child} survived its shell exiting");
        }
    }

    /// A sign-in terminal does not own its tree, so a browser it opens is
    /// not killed when the terminal closes.
    #[cfg(windows)]
    #[test]
    fn closing_a_windows_sign_in_terminal_leaves_its_child_running() {
        let manager = TerminalManager::default();
        let terminal = manager
            .create_sign_in_with_env(
                None,
                std::env::temp_dir().display().to_string(),
                80,
                24,
                vec!["cmd".into(), "/d".into(), "/c".into(), "start /b ping -t 127.0.0.1 >nul & ping -t 127.0.0.1 >nul".into()],
                &Default::default(),
            )
            .unwrap();
        let shell = terminal.child.lock().unwrap().process_id().expect("shell pid");
        let child = ping_child(shell);
        manager.close(terminal.info().id).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        let running = process_running(child);
        kill_process(child);
        assert!(running, "sign-in child {child} was killed with its terminal");
    }
}
