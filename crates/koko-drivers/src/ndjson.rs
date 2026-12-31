//! Newline-delimited JSON over a child process's stdio.

use std::process::Stdio;
use std::sync::Arc;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};

use crate::{DriverError, Result};

pub struct NdjsonChild {
    pub child: Mutex<Child>,
    tree: std::sync::Mutex<Option<crate::process_tree::ProcessTree>>,
    stdin: Mutex<Option<ChildStdin>>,
    /// Lines from stdout, parsed. `None` when stdout closes.
    pub lines: Mutex<mpsc::Receiver<Value>>,
    /// Raw stderr lines, for diagnostics.
    pub stderr: Mutex<mpsc::Receiver<String>>,
    /// Koko asked the process to stop (`kill`), so a signal exit is ours and no fault.
    stop_requested: std::sync::atomic::AtomicBool,
    /// Lines the process wrote on stdout or stderr, JSON or not: a sign of life while it starts.
    output_lines: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// The last stderr lines, whoever reads `stderr`, for saying why the
    /// process exited.
    stderr_tail: Arc<StderrTail>,
}

/// How many stderr lines [`NdjsonChild::stderr_tail`] keeps, and how long each may be.
const STDERR_TAIL_LINES: usize = 8;
const STDERR_LINE_CHARS: usize = 500;

#[derive(Default)]
struct StderrTail {
    lines: std::sync::Mutex<std::collections::VecDeque<String>>,
    closed: std::sync::atomic::AtomicBool,
}

/// How a provider process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessEnd {
    /// It exited with this code.
    Code(i32),
    /// A signal stopped it (Unix). `requested` is true when Koko sent the stop.
    #[cfg_attr(not(unix), allow(dead_code))]
    Signal { signal: i32, requested: bool },
    /// The status could not be read.
    Unknown,
}

impl ProcessEnd {
    pub fn code(self) -> Option<i32> {
        match self {
            Self::Code(code) => Some(code),
            _ => None,
        }
    }
}

/// The conventional name of a Unix signal (`SIGKILL`), or its number.
pub fn signal_name(signal: i32) -> String {
    let name = match signal {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 => "SIGBUS",
        8 => "SIGFPE",
        9 => "SIGKILL",
        11 => "SIGSEGV",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        _ => return format!("signal {signal}"),
    };
    name.to_string()
}

/// Next line from a provider pipe, decoded lossily. A provider that prints
/// one invalid UTF-8 byte (a legacy-encoded path, binary progress) must not
/// end the reader: on stdout that reads as the process exiting, and on
/// stderr the undrained pipe can block the provider once it fills.
async fn next_lossy_line<R>(reader: &mut BufReader<R>, buf: &mut Vec<u8>) -> Option<String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    buf.clear();
    match reader.read_until(b'\n', buf).await {
        Ok(0) | Err(_) => None,
        Ok(_) => {
            if buf.last() == Some(&b'\n') {
                buf.pop();
                if buf.last() == Some(&b'\r') {
                    buf.pop();
                }
            }
            Some(String::from_utf8_lossy(buf).into_owned())
        }
    }
}

impl NdjsonChild {
    pub fn spawn(cmd: Command) -> Result<Self> {
        Self::spawn_with_output_logging(cmd, true)
    }

    pub(crate) fn spawn_quiet(cmd: Command) -> Result<Self> {
        Self::spawn_with_output_logging(cmd, false)
    }

    fn spawn_with_output_logging(mut cmd: Command, log_output: bool) -> Result<Self> {
        // `ProcessTree` stops the child when this handle drops. Tokio's
        // kill-on-drop would SIGKILL it first, even mid OAuth refresh.
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().map_err(|error| crate::binary::explain_spawn_error(error, cmd.as_std().get_program()))?;
        let tree = crate::process_tree::ProcessTree::new(child.id().expect("spawned provider"));
        let stdin = child.stdin.take().ok_or_else(|| DriverError::Protocol("no stdin".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| DriverError::Protocol("no stdout".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| DriverError::Protocol("no stderr".into()))?;

        let output_lines = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let (line_tx, line_rx) = mpsc::channel::<Value>(1024);
        let stdout_lines = output_lines.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            while let Some(line) = next_lossy_line(&mut reader, &mut buf).await {
                stdout_lines.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(line) {
                    Ok(v) => {
                        if line_tx.send(v).await.is_err() {
                            break;
                        }
                    }
                    Err(e) if log_output => {
                        tracing::warn!(%e, line = %line.chars().take(200).collect::<String>(), "non-JSON line on provider stdout")
                    }
                    Err(_) => {}
                }
            }
        });

        let (err_tx, err_rx) = mpsc::channel::<String>(256);
        let stderr_lines = output_lines.clone();
        let stderr_tail = Arc::new(StderrTail::default());
        let tail = stderr_tail.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            while let Some(line) = next_lossy_line(&mut reader, &mut buf).await {
                stderr_lines.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if log_output {
                    tracing::debug!(target: "provider.stderr", "{line}");
                }
                if !line.trim().is_empty() {
                    let mut lines = tail.lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    if lines.len() == STDERR_TAIL_LINES {
                        lines.pop_front();
                    }
                    lines.push_back(line.chars().take(STDERR_LINE_CHARS).collect());
                }
                let _ = err_tx.try_send(line);
            }
            tail.closed.store(true, std::sync::atomic::Ordering::Release);
        });

        Ok(Self {
            tree: std::sync::Mutex::new(Some(tree)),
            child: Mutex::new(child),
            stdin: Mutex::new(Some(stdin)),
            lines: Mutex::new(line_rx),
            stderr: Mutex::new(err_rx),
            stop_requested: std::sync::atomic::AtomicBool::new(false),
            output_lines,
            stderr_tail,
        })
    }

    /// How many lines the process has written on stdout and stderr together. It only grows.
    pub fn output_lines(&self) -> u64 {
        self.output_lines.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// The process id, until the process has been reaped.
    pub fn pid(&self) -> Option<u32> {
        self.tree.lock().unwrap().as_ref().map(|tree| tree.pid())
    }

    /// The last few stderr lines, joined. Waits briefly for stderr to close,
    /// since its last lines can arrive after stdout has.
    pub async fn stderr_tail(&self) -> String {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(250);
        while !self.stderr_tail.closed.load(std::sync::atomic::Ordering::Acquire) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let lines = self.stderr_tail.lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        lines.iter().map(String::as_str).collect::<Vec<_>>().join("\n")
    }

    pub async fn write(&self, value: &Value) -> Result<()> {
        let mut line = serde_json::to_string(value).map_err(|e| DriverError::Protocol(e.to_string()))?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        let stdin = stdin.as_mut().ok_or_else(|| DriverError::ProcessExited("session is closed; send again to resume".into()))?;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    pub async fn close_stdin(&self) -> Result<()> {
        // Dropping the pipe sends EOF. AsyncWrite::shutdown alone does not
        // reliably close a process pipe on every platform.
        self.stdin.lock().await.take();
        Ok(())
    }

    pub async fn close(&self) {
        let graceful = async {
            let _ = self.close_stdin().await;
            self.wait().await;
        };
        if tokio::time::timeout(std::time::Duration::from_secs(5), graceful).await.is_err() {
            self.kill().await;
        }
    }

    /// Stop the process tree: end of input and SIGTERM, then a forced kill
    /// after [`TERMINATE_GRACE`](crate::process_tree::TERMINATE_GRACE). The
    /// grace lets a provider finish saving a rotated OAuth token. End of input
    /// is the only graceful stop on Windows.
    pub async fn kill(&self) {
        self.kill_within(crate::process_tree::TERMINATE_GRACE).await;
    }

    async fn kill_within(&self, grace: std::time::Duration) {
        self.stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
        let mut child = self.child.lock().await;
        let tree = self.tree.lock().unwrap().take();
        let Some(tree) = tree else {
            let _ = child.kill().await;
            return;
        };
        let pid = tree.pid();
        // A writer blocked on a full pipe holds stdin; the signal still stops it.
        if let Ok(mut stdin) = self.stdin.try_lock() {
            stdin.take();
        }
        tree.terminate();
        let deadline = tokio::time::Instant::now() + grace;
        match tokio::time::timeout(grace, child.wait()).await {
            Ok(status) => {
                tracing::debug!(pid, status = ?status.ok(), "provider process exited when asked to stop");
                // The root exiting is not the whole tree stopping: descendants
                // get the rest of the grace, then a kill, before this returns.
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !tree.wait_descendants_stopped(remaining).await {
                    tracing::warn!(pid, "provider root stopped but descendants may still be running");
                }
            }
            Err(_) => {
                tracing::warn!(pid, "provider process did not stop when asked; killing it");
                tree.kill_now();
                let _ = child.kill().await;
            }
        }
    }

    /// Send Ctrl+C to the process group. `false` when the process has already
    /// been reaped or the platform has no such signal.
    pub fn interrupt(&self) -> bool {
        self.tree.lock().unwrap().as_ref().is_some_and(|tree| tree.interrupt())
    }

    pub async fn wait(&self) -> Option<i32> {
        self.wait_end().await.code()
    }

    /// Wait for the process to end and say how: an exit code, or the signal that stopped it.
    pub async fn wait_end(&self) -> ProcessEnd {
        // Never hold the child mutex across wait: stdout can close while the
        // process remains alive, and close/kill must still be able to acquire it.
        loop {
            let status = self.child.lock().await.try_wait();
            match status {
                Ok(Some(status)) => {
                    self.tree.lock().unwrap().take();
                    if let Some(code) = status.code() {
                        return ProcessEnd::Code(code);
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::process::ExitStatusExt;
                        if let Some(signal) = status.signal() {
                            return ProcessEnd::Signal { signal, requested: self.stop_requested.load(std::sync::atomic::Ordering::SeqCst) };
                        }
                    }
                    return ProcessEnd::Unknown;
                }
                Err(_) => return ProcessEnd::Unknown,
                Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
            }
        }
    }
}

/// Owned by the public session handle, never by its reader tasks. Dropping an
/// unfinished spawn future or releasing the handle closes only its own child.
pub struct SessionLifetime {
    _closed: tokio::sync::oneshot::Sender<()>,
    tasks: Vec<tokio::task::AbortHandle>,
}

impl SessionLifetime {
    pub fn new(child: std::sync::Arc<NdjsonChild>) -> Self {
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let _ = rx.await;
            child.kill().await;
        });
        Self { _closed: tx, tasks: Vec::new() }
    }
}

impl SessionLifetime {
    pub fn track(&mut self, task: tokio::task::JoinHandle<()>) {
        self.tasks.push(task.abort_handle());
    }
}

impl Drop for SessionLifetime {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

#[cfg(all(test, unix))]
mod lifecycle_tests {
    use super::*;
    use std::{sync::Arc, time::Duration};

    #[tokio::test]
    async fn closing_stdin_delivers_eof() {
        let child = NdjsonChild::spawn(crate::test_process::echo()).unwrap();
        child.close_stdin().await.unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), child.wait()).await.unwrap(), Some(0));
    }

    /// A process something else killed names its signal; one Koko stopped says so.
    #[tokio::test]
    async fn a_signal_exit_names_the_signal_and_who_sent_it() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "printf '{\"ready\":true}\\n'; kill -KILL $$"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        let end = tokio::time::timeout(Duration::from_secs(2), child.wait_end()).await.unwrap();
        assert_eq!(end, ProcessEnd::Signal { signal: 9, requested: false });
        assert_eq!(signal_name(9), "SIGKILL");
        assert_eq!(signal_name(64), "signal 64");

        let mut cmd = Command::new("sh");
        cmd.args(["-c", "printf '{\"ready\":true}\\n'; sleep 30 & wait"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        ready(&child).await;
        child.kill().await;
        assert!(matches!(child.wait_end().await, ProcessEnd::Signal { requested: true, .. }));
    }

    #[tokio::test]
    async fn stderr_tail_keeps_the_last_lines_whoever_reads_stderr() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "i=0; while [ $i -lt 20 ]; do echo \"line $i\" >&2; i=$((i+1)); done; printf '' >&2; exit 3"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), child.wait()).await.unwrap(), Some(3));
        let tail = child.stderr_tail().await;
        let lines = tail.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), STDERR_TAIL_LINES);
        assert_eq!(lines.last(), Some(&"line 19"));
        assert_eq!(lines[0], "line 12");
    }

    #[tokio::test]
    async fn exit_wait_does_not_block_kill_after_stdout_closes() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "exec 1>&-; exec sleep 30"]);
        let child = Arc::new(NdjsonChild::spawn(cmd).unwrap());
        let waiting = child.clone();
        let waiter = tokio::spawn(async move { waiting.wait().await });
        tokio::time::sleep(Duration::from_millis(40)).await;
        tokio::time::timeout(Duration::from_secs(2), child.kill()).await.expect("kill must not wait on the exit waiter");
        tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap();
    }

    /// One invalid UTF-8 byte must not end either reader: later JSON still
    /// arrives, and stderr keeps draining so the provider cannot block on
    /// a full pipe.
    #[tokio::test]
    async fn invalid_utf8_does_not_end_stdout_or_stderr_readers() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "printf '\\377bad\\n{\"ready\":true}'; printf '\\377bad\\nlast words\\n' >&2"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        let value = tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await }).await.unwrap();
        assert_eq!(value, Some(serde_json::json!({"ready": true})));
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), child.wait()).await.unwrap(), Some(0));
        assert!(child.stderr_tail().await.contains("last words"));
    }

    async fn ready(child: &NdjsonChild) {
        tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
    }

    /// A provider stopped while it saves a rotated OAuth token must be able
    /// to finish the write; SIGKILL would leave a dead refresh token on disk.
    #[tokio::test]
    async fn kill_lets_a_provider_finish_saving_before_it_exits() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = Command::new("sh");
        cmd.current_dir(dir.path())
            .args(["-c", "trap 'sleep 0.3; touch saved; exit 0' TERM; printf '{\"ready\":true}\\n'; sleep 30 & wait"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        ready(&child).await;
        child.kill().await;
        assert!(dir.path().join("saved").exists());
    }

    /// Windows has no SIGTERM for console processes, so end of input is the
    /// graceful stop there. A provider that only reacts to EOF still saves.
    #[tokio::test]
    async fn kill_closes_input_so_a_provider_can_stop_without_signals() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = Command::new("sh");
        cmd.current_dir(dir.path())
            .args(["-c", "trap '' TERM; printf '{\"ready\":true}\\n'; while read line; do :; done; sleep 0.3; touch saved"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        ready(&child).await;
        child.kill().await;
        assert!(dir.path().join("saved").exists());
    }

    #[tokio::test]
    async fn kill_escalates_when_a_provider_ignores_terminate() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "trap '' TERM; printf '{\"ready\":true}\\n'; sleep 30 & wait"]);
        let child = NdjsonChild::spawn(cmd).unwrap();
        ready(&child).await;
        let started = std::time::Instant::now();
        child.kill_within(Duration::from_millis(300)).await;
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(child.child.lock().await.try_wait().unwrap().is_some());
    }

    #[tokio::test]
    async fn dropping_session_owner_stops_launcher_and_children_only() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = Command::new("sh");
        cmd.current_dir(dir.path())
            .args(["-c", "(while [ ! -f proceed ]; do sleep 0.02; done; touch escaped) & printf '{\"ready\":true}\\n'; wait"]);
        let child = Arc::new(NdjsonChild::spawn(cmd).unwrap());
        let mut unrelated = crate::test_process::sleep().arg("30").kill_on_drop(true).spawn().unwrap();
        let lifetime = SessionLifetime::new(child.clone());
        tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        drop(lifetime);
        tokio::time::timeout(Duration::from_secs(2), child.wait()).await.unwrap();
        // Release the child only after cleanup, rather than racing a 300 ms
        // timer against process startup on a loaded machine.
        std::fs::write(dir.path().join("proceed"), "").unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!dir.path().join("escaped").exists());
        assert!(unrelated.try_wait().unwrap().is_none());
        unrelated.kill().await.unwrap();
    }
}
