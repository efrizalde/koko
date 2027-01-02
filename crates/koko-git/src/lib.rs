//! Git plumbing used by the daemon. Everything shells out to `git`, which is
//! the one dependency every user of a coding agent already has.
//!
//! Checkpoints are commits that are never on a branch: a snapshot of the
//! whole working tree (tracked and untracked, ignored files excluded) written
//! with a temporary index and referenced from `refs/koko/<thread>/<turn>/<before|after>`.
//! Diffs are between two such commits, so untracked files show up and the
//! user's real index is never touched. Untracked files and directories of
//! `SNAPSHOT_SKIP_BYTES` or more are left out (named in the commit message)
//! and kept when a snapshot is restored.

pub mod generated;
pub mod history;
mod legacy_encoding;

/// Legacy text decoding shared by diffs and the file pane (#167).
pub use legacy_encoding::{decode_patch, decode_text, detected_encoding, encode_text};
pub mod seed;

use koko_protocol::process::{NoWindow, SpawnError};
use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, Result, anyhow};
use tokio::process::Command;

/// Environment variables that point git at a repository other than the one
/// its working folder names. A daemon started from a git hook, wrapper, or
/// IDE task can inherit them, so every git command clears them first.
/// Variables a caller then sets for one command still apply and win.
pub const REPO_LOCATION_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
];

/// Clear inherited repository-location variables from a git command.
/// Call before setting any deliberate per-command environment.
pub fn scrub_git_env(cmd: &mut Command) {
    koko_protocol::process::strip_spawn_env(cmd);
    for name in REPO_LOCATION_ENV {
        cmd.env_remove(name);
    }
}

/// [`scrub_git_env`] for a blocking command.
pub fn scrub_git_env_std(cmd: &mut std::process::Command) {
    koko_protocol::process::strip_spawn_env_std(cmd);
    for name in REPO_LOCATION_ENV {
        cmd.env_remove(name);
    }
}

/// A `git` command that is safe to spawn.
///
/// On macOS a stub `/usr/bin/git` sits on PATH even when the command line
/// developer tools are not installed, and spawning it raises the system
/// install prompt. So on macOS the program is resolved first: a standalone
/// git on PATH wins, the system git runs only when a valid developer
/// directory proves the tools are present, and otherwise this fails with
/// `NotFound` without spawning anything, which callers already report as
/// git unavailable. The answer is cached for 30 seconds, so installing git
/// or the tools is picked up without a restart. Other platforms spawn bare
/// `git` exactly as before.
pub fn git_command() -> std::io::Result<Command> {
    Ok(Command::new(git_program()?).no_window())
}

/// [`git_command`] for a blocking command.
pub fn git_command_std() -> std::io::Result<std::process::Command> {
    Ok(std::process::Command::new(git_program()?).no_window())
}

#[cfg(not(target_os = "macos"))]
fn git_program() -> std::io::Result<PathBuf> {
    Ok(PathBuf::from("git"))
}

#[cfg(target_os = "macos")]
fn git_program() -> std::io::Result<PathBuf> {
    macos_git().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "git is not installed"))
}

/// The macOS system git shim, which is also the install-prompt stub.
#[cfg(any(target_os = "macos", test))]
const SYSTEM_GIT: &str = "/usr/bin/git";

/// How long a macOS git resolution is reused before PATH and the developer
/// directory are checked again.
#[cfg(target_os = "macos")]
const MACOS_GIT_CACHE: std::time::Duration = std::time::Duration::from_secs(30);

#[cfg(target_os = "macos")]
fn macos_git() -> Option<PathBuf> {
    static CACHE: std::sync::Mutex<Option<(std::time::Instant, Option<PathBuf>)>> = std::sync::Mutex::new(None);
    {
        let cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, git)) = &*cache
            && at.elapsed() < MACOS_GIT_CACHE
        {
            return git.clone();
        }
    }
    let path = std::env::var_os("PATH");
    let developer_dir = std::env::var_os("DEVELOPER_DIR").filter(|value| !value.is_empty()).map(PathBuf::from);
    // Asking xcode-select is only needed when PATH has no standalone git and
    // no DEVELOPER_DIR override already settles the answer.
    let git = match resolve_macos_git(path.as_deref(), developer_dir.as_deref(), None) {
        Some(git) => Some(git),
        None if developer_dir.is_some() => None,
        None => resolve_macos_git(path.as_deref(), None, selected_developer_dir().as_deref()),
    };
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *cache = Some((std::time::Instant::now(), git.clone()));
    git
}

/// The active developer directory from `xcode-select -p`. That tool is not
/// a developer-tools stub, so asking it never raises the install prompt;
/// the answer still has to pass [`resolve_macos_git`]'s check, because it
/// can name a directory that is not installed.
#[cfg(target_os = "macos")]
fn selected_developer_dir() -> Option<PathBuf> {
    let out = std::process::Command::new("/usr/bin/xcode-select").arg("-p").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!dir.is_empty()).then(|| PathBuf::from(dir))
}

/// Which git may run on macOS, from the pieces that decide it. The first
/// executable `git` on PATH that is not the system shim wins, returned
/// canonicalized so a relative PATH entry cannot drift with the command's
/// working folder. With no standalone git, the system git runs only when
/// the developer directory (the `DEVELOPER_DIR` override when set, else
/// the `xcode-select` selection) really holds `usr/bin/git`; a developer
/// directory that points nowhere means the tools are absent. `None` means
/// spawn nothing and report git unavailable.
#[cfg(any(target_os = "macos", test))]
fn resolve_macos_git(path: Option<&std::ffi::OsStr>, developer_dir: Option<&Path>, selected_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = path {
        for dir in std::env::split_paths(path) {
            // An empty PATH entry means the working folder; never run a
            // git that happens to sit in the folder being probed.
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join("git");
            if candidate == Path::new(SYSTEM_GIT) || !is_executable(&candidate) || links_to_system_git(&candidate) {
                continue;
            }
            if let Ok(real) = candidate.canonicalize()
                && real != Path::new(SYSTEM_GIT)
            {
                return Some(real);
            }
        }
    }
    let developer = developer_dir.filter(|dir| !dir.as_os_str().is_empty()).or(selected_dir)?;
    is_executable(&developer.join("usr/bin/git")).then(|| PathBuf::from(SYSTEM_GIT))
}

/// Whether following `path`'s symbolic links passes through the system
/// shim: a link to `/usr/bin/git` is the stub by another name, even though
/// canonicalizing it lands wherever the shim itself points.
#[cfg(any(target_os = "macos", test))]
fn links_to_system_git(path: &Path) -> bool {
    let mut current = path.to_path_buf();
    for _ in 0..40 {
        let Ok(target) = std::fs::read_link(&current) else { return false };
        current =
            if target.is_absolute() { target } else { current.parent().map_or_else(|| target.clone(), |parent| parent.join(&target)) };
        let mut normalized = PathBuf::new();
        for part in current.components() {
            match part {
                std::path::Component::ParentDir => {
                    normalized.pop();
                }
                std::path::Component::CurDir => {}
                part => normalized.push(part.as_os_str()),
            }
        }
        current = normalized;
        if current == Path::new(SYSTEM_GIT) {
            return true;
        }
    }
    false
}

/// Whether `path` is a file this process could execute.
#[cfg(any(target_os = "macos", test))]
fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub const AUTHOR_NAME: &str = "Koko";
pub const AUTHOR_EMAIL: &str = "checkpoint@koko.local";
/// One-command config (`git -c` value) that points git at a hooks folder
/// holding no hooks, so the command runs none of the repository's hooks.
/// Internal ref writes use it: checkpoint, transfer, recovery and safety
/// refs are Koko's own bookkeeping, and writing them must not execute
/// repository code the user never asked to run, nor fail or stall on a
/// slow or failing `reference-transaction` hook. Git actions the user asks
/// for (commit, push, fetch, checkout, stash, deleting a landed branch)
/// do not pass it and keep running hooks exactly as before.
pub const NO_HOOKS_CONFIG: &str = "core.hooksPath=/dev/null";
/// One-command config (`git -c` value) that stops git C-quoting paths with
/// non-ASCII bytes (`"caf\303\251.txt"`) in listings Koko parses or shows.
/// Without it a changed file named with accents or CJK characters reaches
/// clients under a mangled name that matches nothing on disk.
const QUOTE_PATH_OFF: &str = "core.quotepath=false";
/// Keep a single diff response bounded so JSON parsing and rendering cannot
/// monopolize a desktop client's main thread. Metadata is never truncated.
pub const MAX_PATCH_BYTES: usize = 1024 * 1024;
const MB: u64 = 1024 * 1024;
/// Untracked files and directories this large are left out of snapshots:
/// hashing them on every turn held turns open for minutes and copied them
/// into the object store.
pub const SNAPSHOT_SKIP_BYTES: u64 = 100 * MB;
/// The last snapshot's index, kept in the git dir as the next one's stat cache.
const SNAPSHOT_INDEX: &str = "koko-snapshot-index";
/// Commit-message line naming a path a snapshot left out.
const SKIPPED_TRAILER: &str = "Koko-Skipped: ";

/// What git says about a folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepoState {
    Repo,
    /// Git's own answer: this folder is not inside a work tree.
    NotRepo,
    /// The folder does not exist (read from the filesystem's error kind, never from message text).
    Missing,
    /// Git ran but could not answer: it timed out, or failed for a reason other than "not a repository". Nothing is
    /// known about the folder; the reason is git's, for the person to read.
    Failed(String),
    /// Git refuses the folder because another user owns it; the message tells the person what to run.
    Unsafe(String),
    /// Git could not be started (not installed, not on PATH, not allowed to run), so nothing is known about the folder.
    /// `Repo::git_unavailable` makes the typed error the daemon turns into "Install Git".
    GitUnavailable(std::io::ErrorKind),
}

/// How long a repository probe may take before it counts as a failure rather than an answer.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// How long a checkout (`git worktree add`, `git switch`) may take before it
/// is stopped and creation fails with a retryable error. Generous on purpose:
/// a very large repository, a sparse checkout expanding its scope, or a
/// partial clone fetching missing files over a slow link can legitimately
/// take minutes, but no checkout may hold thread creation (and every chat
/// queued behind it) forever.
pub const CHECKOUT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

/// How long a small plumbing probe around a checkout (`rev-parse`,
/// `symbolic-ref`, `config --get`, `merge-base --is-ancestor`) may take.
/// These answer from local refs and config; a minute is already generous,
/// and a hung probe must not block creation either.
const PLUMBING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// How long a stopped checkout's process tree gets to exit on its own
/// before it is killed outright.
const TERMINATE_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// The low-speed window for a worktree checkout's first attempt, applied
/// through environment-scoped `http.lowSpeedLimit`/`http.lowSpeedTime`
/// config: a transfer under this many bytes per second for this many
/// seconds is a dead socket, not a slow one, so git gives up in about
/// half a minute instead of sitting until [`CHECKOUT_TIMEOUT`]. The one
/// retry runs with the limit disabled, so a slow-but-alive remote still
/// finishes; the retry shares the checkout's total time budget.
const STALL_LOW_SPEED_LIMIT: &str = "1000";
const STALL_LOW_SPEED_TIME: &str = "30";

/// Whether git's stderr is the low-speed abort: curl's wording for a
/// transfer that stayed under `http.lowSpeedLimit` for the whole
/// `http.lowSpeedTime` window.
fn is_stall_abort(stderr: &str) -> bool {
    stderr.contains("Operation too slow")
}

/// How long to wait before the one retry of a command that tripped over a
/// sibling worktree being registered (see
/// [`is_worktree_registration_race`]): registration is a few small file
/// writes, so a short pause is enough for it to finish.
const REGISTRATION_RACE_PAUSE: std::time::Duration = std::time::Duration::from_millis(250);

/// Whether a failed git command failed only because it read another
/// worktree's registration files while that worktree was still being
/// created: the `commondir` file exists but its content has not landed
/// yet, or the new worktree's `HEAD` is not readable as an object yet.
/// The match is exact, one fatal line of either shape with no other
/// output beyond git's own `Preparing worktree` line and fetch's
/// follow-up error, so a real failure (a hook that ran, a checkout that
/// started, a corrupt repository) never reads as this race and is never
/// retried. Nothing has been checked out when this fires, so retrying
/// once after a pause cannot run a hook twice.
fn is_worktree_registration_race(error: &str) -> bool {
    // Errors from the checked runners read `git <args> failed: <stderr>`.
    let stderr = error.split_once(" failed: ").map_or(error, |(_, rest)| rest);
    let mut lines = stderr.lines().map(str::trim).filter(|line| !line.is_empty());
    let Some(mut line) = lines.next() else { return false };
    if line.starts_with("Preparing worktree (") && line.ends_with(')') {
        let Some(next) = lines.next() else { return false };
        line = next;
    }
    if !is_registration_fatal(line) {
        return false;
    }
    match lines.next() {
        None => true,
        // Fetch reports the aborted transfer after the fatal line.
        Some(rest) => rest.starts_with("error: ") && rest.ends_with(" did not send all necessary objects") && lines.next().is_none(),
    }
}

/// One fatal line of the registration race: reading a half-written
/// `commondir`, or a half-registered worktree's `HEAD` as a bad object.
fn is_registration_fatal(line: &str) -> bool {
    if let Some(path) = line.strip_prefix("fatal: failed to read ").and_then(|rest| rest.strip_suffix("/commondir: Success")) {
        let mut segments = path.rsplit(['/', '\\']);
        let (Some(id), Some(parent)) = (segments.next(), segments.next()) else { return false };
        return !id.is_empty() && parent == "worktrees";
    }
    if let Some(id) = line.strip_prefix("fatal: bad object worktrees/").and_then(|rest| rest.strip_suffix("/HEAD")) {
        return !id.is_empty() && !id.contains(['/', '\\']);
    }
    false
}

/// A git command that ran past its limit and was stopped, tree and all.
/// Typed so checkout callers can turn it into a clear, retryable failure
/// instead of matching on message text.
#[derive(Debug)]
struct GitTimedOut {
    args: String,
    limit: std::time::Duration,
}

impl std::fmt::Display for GitTimedOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "git {} timed out after {} seconds and was stopped", self.args, self.limit.as_secs())
    }
}

impl std::error::Error for GitTimedOut {}

/// Ask every process in the tree rooted at `pid` to exit. On Unix the child
/// runs in its own process group, so one signal reaches git, its hooks, and
/// any fetch or filter helpers they started. Windows has no such signal for
/// console processes; `taskkill /T` walks the live root's tree instead, and
/// is already forced, so there is no separate graceful step there.
fn terminate_tree(pid: u32) {
    #[cfg(unix)]
    signal_group(pid, libc::SIGTERM);
    #[cfg(windows)]
    taskkill_tree(pid);
}

/// Kill every process in the tree rooted at `pid` now.
fn force_kill_tree(pid: u32) {
    #[cfg(unix)]
    signal_group(pid, libc::SIGKILL);
    #[cfg(windows)]
    taskkill_tree(pid);
}

#[cfg(unix)]
fn signal_group(pid: u32, signal: i32) -> bool {
    // SAFETY: `kill` with a negative pid signals the process group the
    // caller spawned for this command; no memory is touched.
    unsafe { libc::kill(-(pid as i32), signal) == 0 }
}

/// Whether anything in `pid`'s process group still runs. Only meaningful
/// once the root has been reaped: a zombie root still answers for its group.
#[cfg(unix)]
fn tree_alive(pid: u32) -> bool {
    signal_group(pid, 0)
}

#[cfg(windows)]
fn taskkill_tree(pid: u32) {
    let _ = std::process::Command::new("taskkill")
        .no_window()
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// A snapshot's temporary index and its lock file, removed when dropped.
struct TemporaryIndex(PathBuf);

impl Drop for TemporaryIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let mut lock = self.0.as_os_str().to_os_string();
        lock.push(".lock");
        let _ = std::fs::remove_file(PathBuf::from(lock));
    }
}

/// Owns a spawned git command's process tree until it is proven finished.
/// Dropping it armed (the caller cancelled, or the future was dropped)
/// stops the tree the same way a timeout does, so no git, hook, or fetch
/// helper is left running behind a creation that already gave up.
struct TreeGuard {
    pid: u32,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
    armed: bool,
}

// Git for Windows can leave a filter running behind an exited shell. A job
// retains these descendants even after their parent PID disappears. On normal
// completion close the handle without killing any long-lived credential helpers.
#[cfg(windows)]
fn git_job(child: &tokio::process::Child) -> Option<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
    let process = child.raw_handle()?;
    // SAFETY: child owns the live process handle. The unnamed job is owned
    // exactly once, including when a parent job disallows nested jobs.
    unsafe {
        let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if handle.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(handle);
        (AssignProcessToJobObject(handle, process) != 0).then_some(job)
    }
}

impl TreeGuard {
    fn terminate(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            use std::os::windows::io::AsRawHandle;
            // SAFETY: the guard holds the job handle for the duration of this call.
            if unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(job.as_raw_handle(), 1) } != 0 {
                return;
            }
        }
        terminate_tree(self.pid);
    }
}

impl Drop for TreeGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        self.terminate();
        // Drop cannot wait, so a detached thread finishes the job on Unix.
        // It stops polling as soon as the group is gone, so it never
        // signals a recycled id. On Windows `terminate_tree` is already a
        // forced tree kill while the root still links its descendants.
        #[cfg(unix)]
        {
            let pid = self.pid;
            let _ = std::thread::Builder::new().name("koko-git-reap".into()).spawn(move || {
                let deadline = std::time::Instant::now() + TERMINATE_GRACE;
                while std::time::Instant::now() < deadline {
                    if !tree_alive(pid) {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                force_kill_tree(pid);
            });
        }
    }
}

/// Progress git itself reports during a checkout or the fetch a partial
/// clone needs first (`Updating files: 42% (123/456)`, `Receiving objects:
/// 42% (123/456), 1.23 MiB | ...`). `phase` is `"checking-out"` for file
/// updates and `"fetching"` for object transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutProgress {
    pub phase: &'static str,
    pub percent: u8,
    pub items_done: u64,
    pub items_total: u64,
    pub bytes_done: Option<u64>,
    /// Transfer rate git reports after the byte count, when it reports one.
    pub bytes_per_sec: Option<u64>,
}

/// Receives [`CheckoutProgress`] as git reports it, from the pipe task.
pub type CheckoutProgressCallback = std::sync::Arc<dyn Fn(CheckoutProgress) + Send + Sync>;

/// Parse one git progress segment (stderr split on carriage returns), or
/// `None` for ordinary output. A `remote:` prefix is git relaying the
/// server's counting and compressing lines during a fetch.
fn parse_checkout_progress(segment: &str) -> Option<CheckoutProgress> {
    let text = segment.trim().strip_prefix("remote:").map(str::trim).unwrap_or(segment.trim());
    let (label, rest) = text.split_once(':')?;
    let phase = match label.trim() {
        "Updating files" | "Checking out files" => "checking-out",
        "Receiving objects" | "Resolving deltas" | "Counting objects" | "Compressing objects" => "fetching",
        _ => return None,
    };
    let rest = rest.trim();
    let (percent, rest) = rest.split_once('%')?;
    let percent: u8 = percent.trim().parse().ok()?;
    let counts = rest.trim().strip_prefix('(')?;
    let (counts, after) = counts.split_once(')')?;
    let (done, total) = counts.split_once('/')?;
    let size = |value: &str, unit: &str| -> Option<u64> {
        let scale = match unit.trim_end_matches("/s") {
            "B" => 1.0,
            "KiB" | "KB" => 1024.0,
            "MiB" | "MB" => 1024.0 * 1024.0,
            "GiB" | "GB" => 1024.0 * 1024.0 * 1024.0,
            _ => return None,
        };
        Some((value.parse::<f64>().ok()? * scale) as u64)
    };
    let tail = after.trim().strip_prefix(',').map(str::trim);
    let bytes_done = tail.and_then(|tail| {
        let mut parts = tail.split_whitespace();
        size(parts.next()?, parts.next()?)
    });
    let bytes_per_sec = tail.and_then(|tail| tail.split_once('|')).and_then(|(_, rate)| {
        let mut parts = rate.split_whitespace();
        size(parts.next()?, parts.next()?)
    });
    Some(CheckoutProgress {
        phase,
        percent: percent.min(100),
        items_done: done.trim().parse().ok()?,
        items_total: total.trim().parse().ok()?,
        bytes_done,
        bytes_per_sec,
    })
}

/// Why a bounded git command produced no output.
enum RunFailure {
    Spawn(std::io::Error),
    TimedOut,
}

/// Run `cmd` to completion, collecting its output, and stop its whole
/// process tree when `limit` passes (or when the caller cancels, through
/// [`TreeGuard`]). The limit covers the pipes closing too: a descendant
/// that outlives git while holding stdout open is part of the hang, not a
/// reason to wait past the limit. On timeout the tree is asked to exit,
/// killed after [`TERMINATE_GRACE`] if it has not, and the root is reaped
/// before this returns, so the caller can clean up and retry at once.
async fn run_tree(
    mut cmd: Command,
    limit: Option<std::time::Duration>,
    progress: Option<CheckoutProgressCallback>,
) -> Result<std::process::Output, RunFailure> {
    use tokio::io::AsyncReadExt;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(RunFailure::Spawn)?;
    let pid = child.id().expect("spawned git command");
    let mut guard = TreeGuard {
        pid,
        armed: true,
        #[cfg(windows)]
        job: git_job(&child),
    };
    fn pump<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        pipe: Option<R>,
    ) -> (std::sync::Arc<std::sync::Mutex<Vec<u8>>>, tokio::task::JoinHandle<()>) {
        let buffer = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let into = buffer.clone();
        let task = tokio::spawn(async move {
            let Some(mut pipe) = pipe else { return };
            let mut chunk = [0u8; 8192];
            while let Ok(read) = pipe.read(&mut chunk).await {
                if read == 0 {
                    break;
                }
                into.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).extend_from_slice(&chunk[..read]);
            }
        });
        (buffer, task)
    }
    let (stdout, mut stdout_task) = pump(child.stdout.take());
    // With a progress callback, stderr is read segment by segment (git
    // rewrites its progress line with carriage returns): progress segments
    // go to the callback and stay out of the collected output, so a failure
    // message keeps git's words without hundreds of progress rewrites.
    let (stderr, mut stderr_task) = match progress {
        None => pump(child.stderr.take()),
        Some(callback) => {
            let buffer = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let into = buffer.clone();
            let mut pipe = child.stderr.take();
            let task = tokio::spawn(async move {
                let Some(pipe) = pipe.as_mut() else { return };
                let mut pending: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 8192];
                let handle = |segment: &[u8], into: &std::sync::Arc<std::sync::Mutex<Vec<u8>>>| {
                    let text = String::from_utf8_lossy(segment);
                    match parse_checkout_progress(&text) {
                        Some(progress) => callback(progress),
                        None => into.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).extend_from_slice(segment),
                    }
                };
                while let Ok(read) = pipe.read(&mut chunk).await {
                    if read == 0 {
                        break;
                    }
                    pending.extend_from_slice(&chunk[..read]);
                    while let Some(end) = pending.iter().position(|byte| *byte == b'\r' || *byte == b'\n') {
                        let segment: Vec<u8> = pending.drain(..=end).collect();
                        handle(&segment, &into);
                    }
                }
                if !pending.is_empty() {
                    handle(&pending, &into);
                }
            });
            (buffer, task)
        }
    };
    let work = async {
        let status = child.wait().await;
        let _ = tokio::join!(&mut stdout_task, &mut stderr_task);
        status
    };
    let status = match limit {
        Some(limit) => match tokio::time::timeout(limit, work).await {
            Ok(status) => status,
            Err(_) => {
                guard.terminate();
                if tokio::time::timeout(TERMINATE_GRACE, child.wait()).await.is_err() {
                    force_kill_tree(pid);
                    let _ = tokio::time::timeout(TERMINATE_GRACE, child.wait()).await;
                }
                // The root is reaped; prove the rest of the group is gone
                // too, killing again if a descendant ignored the first ask.
                #[cfg(unix)]
                {
                    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                    while tree_alive(pid) && tokio::time::Instant::now() < deadline {
                        force_kill_tree(pid);
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
                guard.armed = false;
                stdout_task.abort();
                stderr_task.abort();
                return Err(RunFailure::TimedOut);
            }
        },
        None => work.await,
    };
    guard.armed = false;
    let status = status.map_err(RunFailure::Spawn)?;
    let take = |buffer: std::sync::Arc<std::sync::Mutex<Vec<u8>>>| {
        std::mem::take(&mut *buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    };
    Ok(std::process::Output { status, stdout: take(stdout), stderr: take(stderr) })
}

/// The environment that makes git's messages the untranslated ones, so "not a git repository" is recognised the same
/// way on every install. `LANGUAGE` is cleared too: gettext reads it ahead of `LC_ALL`.
const PROBE_LOCALE: [(&str, &str); 2] = [("LC_ALL", "C"), ("LANGUAGE", "")];

/// What `git rev-parse --is-inside-work-tree` said, as a state. A git that did not start is its own state, not "not a
/// repo"; so is any failure other than git's own not-a-repository answer (exit 128 with that message, read under
/// [`PROBE_LOCALE`]).
fn probe_state(out: std::io::Result<std::process::Output>, path: &Path) -> RepoState {
    match out {
        Ok(out) if out.status.success() => RepoState::Repo,
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            if let Some(message) = dubious_ownership(&stderr, path) {
                return RepoState::Unsafe(message);
            }
            // Git's own line, not the words anywhere: a path in another message may contain them.
            if out.status.code() == Some(128) && stderr.lines().any(|line| line.trim_start().starts_with("fatal: not a git repository")) {
                return RepoState::NotRepo;
            }
            let reason = stderr.lines().map(str::trim).find(|line| !line.is_empty()).map(str::to_string);
            RepoState::Failed(reason.unwrap_or_else(|| match out.status.code() {
                Some(code) => format!("git exited with status {code}"),
                None => "git was stopped before it answered".to_string(),
            }))
        }
        Err(error) => RepoState::GitUnavailable(error.kind()),
    }
}

/// The message for git's "dubious ownership" refusal, or `None` for any other stderr. Koko never
/// writes the user's global git config itself.
pub fn dubious_ownership(stderr: &str, path: &Path) -> Option<String> {
    if !stderr.contains("dubious ownership") {
        return None;
    }
    // git names the folder as it sees it: "repository at 'D:/work/repo'".
    let named = stderr.split("repository at '").nth(1).and_then(|rest| rest.split('\'').next()).filter(|name| !name.is_empty());
    let shown = named.map(str::to_string).unwrap_or_else(|| simplify_path(path).to_string_lossy().replace('\\', "/"));
    Some(format!("Git refuses this folder because another user owns it. Run: git config --global --add safe.directory {shown}"))
}

/// `path` without the `\\?\` prefix that `canonicalize` adds on Windows (`\\?\D:\x` becomes `D:\x`,
/// `\\?\UNC\host\share` becomes `\\host\share`), which git and people do not expect. Other paths
/// come back unchanged.
pub fn simplify_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        // Only a drive path: `\\?\Volume{..}` and device paths keep their prefix.
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes.get(2).is_none_or(|b| *b == b'\\') {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// Spellings of `path` that name the same folder: as written, and with
/// its parent resolved, since git records a worktree under the resolved
/// parent while a caller may hold a symlinked spelling of it. The folder
/// itself may be gone, so only the parent can be resolved.
fn path_spellings(path: &Path) -> Vec<String> {
    fn normalized(path: &Path) -> String {
        let text = simplify_path(path).to_string_lossy().replace('\\', "/");
        let mut parts: Vec<&str> = Vec::new();
        for part in text.split('/') {
            match part {
                "" | "." => {}
                ".." if parts.last().is_some_and(|last| *last != ".." && !last.ends_with(':')) => {
                    parts.pop();
                }
                part => parts.push(part),
            }
        }
        let joined = parts.join("/");
        let joined = if text.starts_with('/') { format!("/{joined}") } else { joined };
        #[cfg(windows)]
        let joined = joined.to_lowercase();
        joined
    }
    let mut spellings = vec![normalized(path)];
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
        && let Ok(parent) = parent.canonicalize()
    {
        spellings.push(normalized(&parent.join(name)));
    }
    spellings.sort();
    spellings.dedup();
    spellings
}

/// An untracked path too large to snapshot.
#[derive(Debug, Clone)]
struct SkippedPath {
    path: String,
    /// Size counted up to the limit.
    bytes: u64,
}

/// Every local branch tip, the branch checked out here and the remote's
/// default branch, read with one `for-each-ref`.
#[derive(Debug, Clone, Default)]
pub struct RefTips {
    /// Branch name to its tip commit.
    pub branches: std::collections::BTreeMap<String, String>,
    /// The branch checked out in this working tree (`None` when detached).
    pub current: Option<String>,
    /// The remote's default branch as the clone recorded it (`origin/HEAD`).
    pub origin_default: Option<String>,
}

/// One local branch from `for-each-ref`.
#[derive(Debug, Clone)]
pub struct BranchRef {
    pub name: String,
    pub upstream: Option<String>,
    /// Committer time of the tip, unix seconds.
    pub committed_at: i64,
}

pub struct Repo {
    /// Directory git commands run in (the project root or a worktree).
    pub workdir: PathBuf,
    /// Extra environment for every git command (tests isolate the user's
    /// global configuration with it).
    env: Vec<(String, String)>,
}

/// What a git command printed, whatever its exit status.
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub success: bool,
    /// The exit code, when git exited normally (`merge-base --is-ancestor`
    /// answers through it: 0 yes, 1 no, anything else an error).
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// How `Repo::merge_no_ff` ended. A conflicting merge is aborted, so the
/// working tree is back to how it was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    Merged { commit: String },
    AlreadyUpToDate,
    Conflict { paths: Vec<String> },
}

/// What `Repo::merge_tree_check` found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeCheck {
    Clean,
    Conflicts(Vec<String>),
    /// This git cannot check without merging (older than 2.38).
    Unknown,
}

/// How a branch's work is proven contained in a target history. See
/// `Repo::branch_landing` for the proofs behind each form.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Landing {
    /// The branch tip is reachable from the target.
    Ancestor,
    /// Merging the branch into the target changes nothing.
    TreeContained,
    /// Every branch commit has a patch-equivalent commit in the target.
    PatchEquivalent,
}

/// Work bounds for the patch-equivalence proof in `branch_landing`: past
/// these, the verdict falls back to not landed instead of scanning on.
const MAX_LANDING_BRANCH_COMMITS: usize = 256;
const MAX_LANDING_TARGET_COMMITS: usize = 2048;

/// One entry of `git status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusEntry {
    /// Two-letter porcelain code, such as ` M`, `A ` or `??`.
    pub code: String,
    pub path: String,
}

/// Changes of the working tree against HEAD (or the index).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkingDiff {
    pub files: Vec<WorkingDiffFile>,
    pub patch: String,
    pub patch_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkingDiffFile {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}

/// One commit of `git log`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LogEntry {
    pub hash: String,
    pub author: String,
    /// Author date, strict ISO 8601.
    pub date: String,
    pub subject: String,
    /// Parent hashes, first parent first; empty for a root commit.
    pub parents: Vec<String>,
    /// Branch, remote, and tag labels pointing at this commit (`tag: v1` keeps its prefix).
    pub refs: Vec<String>,
    /// The full commit message; empty when the caller only asked for the subject.
    pub message: String,
}

/// One path of a `--name-status -M` listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathChange {
    pub status: FileStatus,
    /// The new path for a rename or copy.
    pub path: String,
    /// The old path of a rename or copy.
    pub old_path: Option<String>,
}

/// A commit with the paths it changed, from `Repo::log_range`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntryWithFiles {
    pub entry: LogEntry,
    pub files: Vec<PathChange>,
}

/// One blob inspected from a git revision without loading oversized payloads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobInfo {
    pub oid: String,
    pub size: u64,
    pub header: Vec<u8>,
}

/// Full bytes of a blob read from a git revision within a caller-supplied cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobData {
    pub oid: String,
    pub size: u64,
    pub bytes: Vec<u8>,
}

/// Why a blob read from git returned no bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobReadError {
    InvalidArg,
    TooLarge { size: u64 },
    Failed(String),
}

/// Validates a full git object id (SHA-1 or SHA-256 hex) so revision arguments
/// cannot inject flags or ref expressions.
pub fn is_valid_oid(rev: &str) -> bool {
    matches!(rev.len(), 40 | 64) && rev.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_safe_blob_path(path: &str) -> bool {
    !path.is_empty() && !path.starts_with('/') && !path.contains('\0') && !path.split('/').any(|part| part == "..")
}

/// The destination path of a `git diff --numstat` path field.
/// Only expands rename syntax (`" => "`) so literal braces in filenames
/// (such as Windows `{GUID}.db` cache files) are preserved intact.
fn numstat_new_path(rest: &str) -> String {
    let Some(arrow) = rest.find(" => ") else {
        return rest.to_string();
    };
    if let Some(open) = rest[..arrow].rfind('{')
        && let Some(rel_close) = rest[arrow + 4..].find('}')
    {
        let close = arrow + 4 + rel_close;
        let prefix = &rest[..open];
        let new_part = &rest[arrow + 4..close];
        let suffix = &rest[close + 1..];
        return format!("{prefix}{new_part}{suffix}").replace("//", "/");
    }
    rest[arrow + 4..].to_string()
}

pub use koko_protocol::{Diff, DiffStat, FileChange, FileStatus, WorktreeHead};

/// Git could not be started (not installed, not on PATH, not allowed to run), as a typed error
/// the daemon turns into "Install Git" rather than a failed command.
fn spawn_error(error: std::io::Error) -> SpawnError {
    SpawnError::new("git", error)
}

impl Repo {
    pub fn new(workdir: impl Into<PathBuf>) -> Self {
        Self { workdir: workdir.into(), env: Vec::new() }
    }

    /// The same repository with extra environment variables on every command.
    pub fn with_env(mut self, env: impl IntoIterator<Item = (String, String)>) -> Self {
        self.env.extend(env);
        self
    }

    async fn git(&self, args: &[&str]) -> Result<String> {
        self.git_env(args, &[]).await
    }

    async fn git_env(&self, args: &[&str], env: &[(&str, &str)]) -> Result<String> {
        Ok(String::from_utf8_lossy(&self.git_env_bytes(args, env).await?).trim_end().to_string())
    }

    /// Like [`Repo::git_env`], but the raw stdout bytes: patch output
    /// carries file content in the file's own encoding, which
    /// `legacy_encoding` decodes for display.
    async fn git_env_bytes(&self, args: &[&str], env: &[(&str, &str)]) -> Result<Vec<u8>> {
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(&self.workdir).args(args).stdin(Stdio::null());
        cmd.envs(self.env.iter().map(|(k, v)| (k, v)));
        for (k, v) in env {
            cmd.env(k, v);
        }
        let out = cmd.output().await.map_err(spawn_error)?;
        if !out.status.success() {
            return Err(anyhow!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(out.stdout)
    }

    /// Run a Git command where a non-zero status is meaningful output rather
    /// than a transport failure (for example `update-index --really-refresh`).
    async fn git_env_allow_nonzero(&self, args: &[&str], env: &[(&str, &str)]) -> Result<()> {
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(&self.workdir).args(args).stdin(Stdio::null());
        cmd.envs(self.env.iter().map(|(k, v)| (k, v)));
        for (k, v) in env {
            cmd.env(k, v);
        }
        cmd.output().await.map_err(spawn_error)?;
        Ok(())
    }

    /// Like [`Repo::is_repo`], but says why git refused a folder it would otherwise open: a daemon
    /// running as another user (a scheduled task on Windows) meets git's ownership check.
    /// A folder that does not exist is [`RepoState::Missing`], decided from the filesystem's error kind; a git that
    /// takes longer than 20 s is [`RepoState::Failed`]. Neither is ever reported as "not a repository".
    pub async fn probe(path: &Path) -> RepoState {
        match tokio::fs::metadata(path).await {
            Ok(meta) if !meta.is_dir() => return RepoState::NotRepo,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return RepoState::Missing,
            Err(error) => return RepoState::Failed(format!("the folder could not be read ({})", error.kind())),
        }
        let mut cmd = match git_command() {
            Ok(cmd) => cmd,
            Err(error) => return RepoState::GitUnavailable(error.kind()),
        };
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(path).args(["rev-parse", "--is-inside-work-tree"]);
        cmd.envs(PROBE_LOCALE);
        match run_tree(cmd, Some(PROBE_TIMEOUT), None).await {
            Ok(out) => probe_state(Ok(out), path),
            Err(RunFailure::Spawn(error)) => probe_state(Err(error), path),
            Err(RunFailure::TimedOut) => RepoState::Failed(format!("git did not answer within {} seconds", PROBE_TIMEOUT.as_secs())),
        }
    }

    /// The typed error for a git that could not start (`RepoState::GitUnavailable`): a [`SpawnError`] for `git`, which the daemon
    /// turns into a `tool_missing` problem rather than "not a repo".
    pub fn git_unavailable(kind: std::io::ErrorKind) -> SpawnError {
        let reason = if kind == std::io::ErrorKind::NotFound { "program not found" } else { "program could not start" };
        spawn_error(std::io::Error::new(kind, reason))
    }

    /// Whether `path` is inside a work tree, with a git that cannot start reported as that typed error (a [`SpawnError`]
    /// in the chain) and any other failure as an error carrying git's reason, instead of as "no". Use it where the answer
    /// reaches a person ("Install Git" beats "not a repository"); [`Repo::is_repo`] is the quiet form.
    pub async fn check(path: &Path) -> Result<bool> {
        match Self::probe(path).await {
            RepoState::GitUnavailable(kind) => Err(Self::git_unavailable(kind).into()),
            RepoState::Failed(reason) => Err(anyhow!("Git could not read this folder: {reason}")),
            state => Ok(state == RepoState::Repo),
        }
    }

    /// Whether `path` is inside a work tree. Anything but git's yes answers `false`; [`Repo::probe`] tells them apart.
    pub async fn is_repo(path: &Path) -> bool {
        Self::probe(path).await == RepoState::Repo
    }

    /// Whether git ignores `path` (relative to the workdir). A tracked file is
    /// not ignored: its changes would still be committed.
    pub async fn is_ignored(&self, path: &str) -> Result<bool> {
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        let out = cmd
            .arg("-C")
            .arg(&self.workdir)
            .args(["check-ignore", "-q", "--"])
            .arg(path)
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .await
            .map_err(spawn_error)?;
        match out.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(anyhow!("git check-ignore failed: {}", String::from_utf8_lossy(&out.stderr).trim())),
        }
    }

    /// Whether git tracks `path` (in the index), so writing a secret to it would put the secret in commits.
    pub async fn is_tracked(&self, path: &str) -> Result<bool> {
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        let out = cmd
            .arg("-C")
            .arg(&self.workdir)
            .args(["ls-files", "--error-unmatch", "--"])
            .arg(path)
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .await
            .map_err(spawn_error)?;
        Ok(out.status.success())
    }

    pub async fn toplevel(&self) -> Result<PathBuf> {
        Ok(PathBuf::from(self.git(&["rev-parse", "--show-toplevel"]).await?))
    }

    pub async fn git_dir(&self) -> Result<PathBuf> {
        let d = self.git(&["rev-parse", "--absolute-git-dir"]).await?;
        Ok(PathBuf::from(d))
    }

    async fn index_path(&self) -> Result<PathBuf> {
        let path = PathBuf::from(self.git(&["rev-parse", "--git-path", "index"]).await?);
        if path.is_absolute() { Ok(path) } else { Ok(self.workdir.join(path)) }
    }

    pub async fn head(&self) -> Option<String> {
        self.git_checked(&["rev-parse", "--verify", "HEAD"], PLUMBING_TIMEOUT).await.ok().map(|out| out.stdout)
    }

    /// The empty tree id in this repository's object format: the parent of
    /// a root commit, and the base of a repository with no commits yet. The
    /// SHA-1 and SHA-256 ids differ, so ask the repository which format it
    /// uses. A Git too old to report the format, or any other answer, falls
    /// back to the SHA-1 id, which is what such a Git creates.
    pub async fn empty_tree(&self) -> String {
        match self.git_checked(&["rev-parse", "--show-object-format"], PLUMBING_TIMEOUT).await {
            Ok(out) if out.stdout.trim() == "sha256" => "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321".to_string(),
            _ => "4b825dc642cb6eb9a060e54bf8d69288fbee4904".to_string(),
        }
    }

    /// The tree the index would commit (`git write-tree`): the staged state,
    /// exactly. Fails while the index holds unmerged entries.
    pub async fn index_tree(&self) -> Result<String> {
        self.git(&["write-tree"])
            .await
            .map(|tree| tree.trim().to_string())
            .map_err(|error| anyhow!("cannot read the staged changes (unmerged index?): {error}"))
    }

    pub async fn current_branch(&self) -> Option<String> {
        self.git_checked(&["symbolic-ref", "--short", "-q", "HEAD"], PLUMBING_TIMEOUT)
            .await
            .ok()
            .map(|out| out.stdout)
            .filter(|s| !s.is_empty())
    }

    /// Branch state of this working tree, read from git now: the checked-out
    /// branch, or the commit HEAD is detached at. Read-only: `symbolic-ref`
    /// and `rev-parse` never touch the index or the working tree.
    pub async fn head_state(&self) -> WorktreeHead {
        match self.current_branch().await {
            Some(branch) => WorktreeHead { branch: Some(branch), ..Default::default() },
            None => WorktreeHead { detached_commit: self.head().await, ..Default::default() },
        }
    }

    /// Local branches, most recently committed first.
    pub async fn branches(&self) -> Result<Vec<BranchRef>> {
        let out = self
            .git(&[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname:short)%09%(upstream:short)%09%(committerdate:unix)",
                "refs/heads",
            ])
            .await?;
        Ok(out
            .lines()
            .filter_map(|line| {
                let mut it = line.split('\t');
                let name = it.next()?.trim().to_string();
                if name.is_empty() {
                    return None;
                }
                let upstream = it.next().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                let committed_at = it.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                Some(BranchRef { name, upstream, committed_at })
            })
            .collect())
    }

    /// Remote-tracking branches (`origin/feature`), most recently committed
    /// first. Each remote's `HEAD` alias is left out.
    pub async fn remote_branches(&self) -> Result<Vec<BranchRef>> {
        let out =
            self.git(&["for-each-ref", "--sort=-committerdate", "--format=%(refname)%09%(committerdate:unix)", "refs/remotes"]).await?;
        Ok(out
            .lines()
            .filter_map(|line| {
                let mut it = line.split('\t');
                let name = it.next()?.trim().strip_prefix("refs/remotes/")?.to_string();
                if name.is_empty() || name.ends_with("/HEAD") {
                    return None;
                }
                let committed_at = it.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                Some(BranchRef { name, upstream: None, committed_at })
            })
            .collect())
    }

    /// Fetch every remote and prune branches deleted there. Never prompts: a
    /// remote that needs credentials fails instead. A fetch that only
    /// tripped over a sibling worktree being registered retries once
    /// after a short pause; every other failure returns at once.
    pub async fn fetch_all(&self) -> Result<()> {
        let args = ["fetch", "--all", "--prune", "--quiet"];
        match self.git_env(&args, &[("GIT_TERMINAL_PROMPT", "0")]).await {
            Ok(_) => Ok(()),
            Err(error) if is_worktree_registration_race(&format!("{error:#}")) => {
                tokio::time::sleep(REGISTRATION_RACE_PAUSE).await;
                self.git_env(&args, &[("GIT_TERMINAL_PROMPT", "0")]).await.map(|_| ())
            }
            Err(error) => Err(error),
        }
    }

    /// The remote counterpart of a base branch: `(remote, branch on that
    /// remote, remote-tracking ref)`. A local branch's configured tracking branch wins, then
    /// the remote it would push to with the same branch name. A base that is
    /// itself a remote-tracking name (`origin/feature`) names its own remote.
    /// `None` when no remote could hold it.
    async fn base_counterpart(&self, base: &str) -> Option<(String, String, String)> {
        let local = self.rev_parse(&format!("refs/heads/{base}")).await.is_ok();
        if local {
            if let Some(remote) = self.config_get(&format!("branch.{base}.remote")).await
                && remote != "."
                && let Some(merge) = self.config_get(&format!("branch.{base}.merge")).await
                && let Some(branch) = merge.strip_prefix("refs/heads/")
            {
                return Some((remote.clone(), branch.to_string(), format!("refs/remotes/{remote}/{branch}")));
            }
            let remote = self.push_remote(base).await?;
            return Some((remote.clone(), base.to_string(), format!("refs/remotes/{remote}/{base}")));
        }
        let (remote, branch) = base.split_once('/')?;
        if branch.is_empty() || self.git(&["remote"]).await.ok()?.lines().all(|name| name != remote) {
            return None;
        }
        Some((remote.to_string(), branch.to_string(), format!("refs/remotes/{base}")))
    }

    /// Which commit a base branch means right now, without fetching: the
    /// remote-tracking tip when the local branch is only behind it (so work
    /// forked from the fresh tip is not compared against commits that merely
    /// arrived on the base), the local tip when it has unpushed or diverged
    /// commits, and whichever exists alone. `None` when neither exists.
    pub async fn comparison_base(&self, base: &str) -> Option<String> {
        let local = self.rev_parse(&format!("refs/heads/{base}")).await.ok();
        let remote = match self.base_counterpart(base).await {
            Some((_, _, tracking)) => self.rev_parse(&tracking).await.ok(),
            None => None,
        };
        match (local, remote) {
            (Some(local), Some(remote)) if local != remote => {
                if self.is_ancestor(&local, &remote).await.unwrap_or(false) {
                    Some(remote)
                } else {
                    Some(local)
                }
            }
            (Some(local), _) => Some(local),
            (None, remote) => remote,
        }
    }

    /// The start commit for a new worktree forked from `base`: fetch the base
    /// branch first (bounded by `bound`, never prompting, every failure
    /// silent) when `fetch` is on, then answer as `comparison_base` does, so
    /// a local base that is only behind starts at the newest remote commit
    /// without the local branch moving, and an unreachable or slow remote
    /// starts from the last fetched tip. With `fetch` off no fetch happens
    /// and the local branch is the start as it stands (a remote-tracking
    /// base still starts from its last fetched tip). The local branch comes
    /// back qualified (`refs/heads/...`), and so does a base that exists
    /// nowhere, so a same-named tag can neither shadow the branch nor stand
    /// in for a deleted one: git resolves a bare name to the tag first, or
    /// refuses it as ambiguous.
    pub async fn fresh_base_start(&self, base: &str, fetch: bool, bound: std::time::Duration) -> String {
        if fetch && let Some((remote, branch, tracking)) = self.base_counterpart(base).await {
            let refspec = format!("+refs/heads/{branch}:{tracking}");
            // The bound is the whole point: a slow remote delays creation by
            // at most this long, then the last fetched tip is used. The
            // bounded runner stops the fetch's whole tree (an ssh or
            // credential helper included), not just git itself. A fetch
            // that only tripped over a sibling worktree being registered
            // retries once inside the same bound, so a batch of thread
            // starts still forks from the fresh tip.
            let started = std::time::Instant::now();
            let args = ["fetch", "--quiet", "--no-tags", &remote, &refspec];
            let first = self.output_with(&args, &[("GIT_TERMINAL_PROMPT", "0")], Some(bound)).await;
            if let Ok(out) = first
                && !out.success
                && is_worktree_registration_race(&out.stderr)
                && let Some(remaining) = bound.checked_sub(started.elapsed() + REGISTRATION_RACE_PAUSE)
                && !remaining.is_zero()
            {
                tokio::time::sleep(REGISTRATION_RACE_PAUSE).await;
                let _ = self.output_with(&args, &[("GIT_TERMINAL_PROMPT", "0")], Some(remaining)).await;
            }
        }
        if !fetch && self.rev_parse(&format!("refs/heads/{base}")).await.is_ok() {
            return format!("refs/heads/{base}");
        }
        self.comparison_base(base).await.unwrap_or_else(|| format!("refs/heads/{base}"))
    }

    /// Check out a branch in this working tree. A remote-tracking branch
    /// (`origin/feature`) without a local one gets a local branch tracking it.
    /// The probes and the checkout itself are time-bounded
    /// ([`PLUMBING_TIMEOUT`], [`CHECKOUT_TIMEOUT`]): a hung checkout fails
    /// visibly instead of holding creation, and its process tree is stopped.
    /// `--no-overwrite-ignore` keeps git from silently replacing an ignored
    /// local file (a private `.env`, say) when the target branch tracks a
    /// file at the same path: git refuses and names the file instead, the
    /// same refusal an untracked file already gets. A git too old for the
    /// flag fails visibly rather than falling back to overwriting.
    pub async fn switch(&self, branch: &str) -> Result<()> {
        if self.rev_parse(&format!("refs/heads/{branch}")).await.is_err() && self.rev_parse(&format!("refs/remotes/{branch}")).await.is_ok()
        {
            return self.checkout(&["switch", "--track", "--no-overwrite-ignore", branch], CHECKOUT_TIMEOUT).await;
        }
        self.checkout(&["switch", "--no-overwrite-ignore", branch], CHECKOUT_TIMEOUT).await
    }

    /// Snapshot the working tree into a dangling commit and return its hash.
    ///
    /// The temporary index is seeded from the last snapshot's index (kept in
    /// the git dir, one per folder of the repository), so untracked files
    /// that did not change are not hashed again; the user's index seeds the
    /// first one. A snapshot only re-reads the working tree under its own
    /// folder, so in a subfolder the entries outside it are copied from the
    /// user's index, as a fresh seed would have them. Untracked files and
    /// directories of `SNAPSHOT_SKIP_BYTES` or more are left out and named in
    /// the commit message, and `restore` keeps them.
    pub async fn snapshot(&self, message: &str) -> Result<String> {
        self.snapshot_excluding(message, &[]).await
    }

    /// `snapshot`, leaving out `exclude` (paths relative to the workdir, such as
    /// the nested repositories of a group folder). Each exclusion set keeps its
    /// own stat-cache index.
    pub async fn snapshot_excluding(&self, message: &str, exclude: &[String]) -> Result<String> {
        let (git_dir, location) = tokio::join!(self.git_dir(), self.git(&["rev-parse", "--show-toplevel", "--show-prefix"]));
        let git_dir = git_dir?;
        let location = location?;
        let mut lines = location.lines();
        let toplevel = PathBuf::from(lines.next().unwrap_or_default());
        let prefix = lines.next().unwrap_or_default().to_string();
        let key = if exclude.is_empty() { prefix.clone() } else { format!("{prefix}\0{}", exclude.join("\0")) };
        let kept = git_dir.join(snapshot_index_name(&key));
        if tokio::fs::try_exists(&kept).await.unwrap_or(false) {
            match self.snapshot_seeded(message, &git_dir, &kept, true, &toplevel, &prefix, exclude).await {
                Ok(commit) => return Ok(commit),
                Err(error) => {
                    // A kept index must never fail every later checkpoint.
                    tracing::warn!(workdir = %self.workdir.display(), %error, "snapshot from the kept index failed, retrying from the user's index");
                    let _ = tokio::fs::remove_file(&kept).await;
                }
            }
        }
        self.snapshot_seeded(message, &git_dir, &kept, false, &toplevel, &prefix, exclude).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn snapshot_seeded(
        &self,
        message: &str,
        git_dir: &Path,
        persistent: &Path,
        reuse: bool,
        toplevel: &Path,
        prefix: &str,
        exclude: &[String],
    ) -> Result<String> {
        let (working_index, head) = tokio::join!(self.index_path(), self.head());
        let index = git_dir.join(format!("koko-index-{}", uuid::Uuid::new_v4().simple()));
        // Removed however this ends, a snapshot cut short by its caller's
        // time budget included: git's tree is stopped by `TreeGuard`, and
        // its temporary index must not stay behind in the git directory.
        let _index_files = TemporaryIndex(index.clone());
        let index_str = index.to_string_lossy().to_string();
        let env = [("GIT_INDEX_FILE", index_str.as_str())];
        async {
            let mut from_snapshot_index = false;
            let mut seed_metadata = None;
            let kept = reuse.then(|| persistent.to_path_buf());
            for (seed, is_snapshot_index) in [(kept, true), (working_index.ok(), false)] {
                let Some(seed) = seed else { continue };
                match tokio::fs::metadata(&seed).await {
                    Ok(metadata) => {
                        // Reuse the seed's stat cache instead of re-hashing the
                        // whole worktree.
                        tokio::fs::copy(&seed, &index).await.with_context(|| format!("copy git index {}", seed.display()))?;
                        seed_metadata = Some(metadata);
                        from_snapshot_index = is_snapshot_index;
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error).with_context(|| format!("stat git index {}", seed.display())),
                }
            }

            if seed_metadata.is_none()
                && let Some(head) = head.as_deref()
            {
                self.git_env(&["read-tree", head], &env).await?;
            }
            if let Some(metadata) = seed_metadata {
                // Verify racily-clean entries without throwing away the copied
                // stat cache. A non-zero status only means paths need updating.
                self.git_env_allow_nonzero(&["update-index", "--really-refresh"], &env).await?;
                restore_file_times(&index, &metadata)?;
            }
            if from_snapshot_index {
                if !prefix.is_empty() {
                    let top = Repo { workdir: toplevel.to_path_buf(), env: self.env.clone() };
                    top.copy_user_entries_outside(prefix, &env).await?;
                }
                self.match_tracked_ignored_files(&env).await?;
            }
            let skipped = self.large_untracked(exclude).await?;
            let mut excludes = skipped.iter().map(|entry| format!(":(exclude,literal){}", entry.path)).collect::<Vec<_>>();
            excludes.extend(exclude_pathspecs(exclude));
            if !skipped.is_empty() {
                // An earlier snapshot may still hold a path that has grown too large.
                let literal = skipped.iter().map(|entry| format!(":(literal){}", entry.path)).collect::<Vec<_>>();
                let mut rm = vec!["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch", "--"];
                rm.extend(literal.iter().map(String::as_str));
                self.git_env(&rm, &env).await?;
            }
            let mut add = vec!["add", "-A", "--", "."];
            add.extend(excludes.iter().map(String::as_str));
            if let Err(error) = self.git_env(&add, &env).await {
                // A sparse checkout whose scope holds no tracked file (or an
                // untracked file outside the scope) makes the plain add fail
                // on paths outside the sparse definition, which would bounce
                // the first message in such a worktree. The snapshot index is
                // temporary, so staging with `--sparse` is safe there: it
                // keeps skip-worktree entries (and their content) instead of
                // recording them deleted, and captures untracked files. Any
                // other failure keeps its real git error.
                if !self.sparse_checkout_in_play(&env).await {
                    return Err(error);
                }
                let mut sparse_add = vec!["add", "-A", "--sparse", "--", "."];
                sparse_add.extend(excludes.iter().map(String::as_str));
                self.git_env(&sparse_add, &env).await?;
            }
            let tree = self.git_env(&["write-tree"], &env).await?;
            let mut message = message.to_string();
            if !skipped.is_empty() {
                message.push('\n');
                for entry in &skipped {
                    message.push_str(&format!("\n{SKIPPED_TRAILER}{} ({} MB or more, not snapshotted)", entry.path, entry.bytes / MB));
                }
                tracing::info!(
                    workdir = %self.workdir.display(),
                    skipped = ?skipped.iter().map(|entry| entry.path.as_str()).collect::<Vec<_>>(),
                    "left large untracked paths out of the snapshot"
                );
            }
            let mut args = vec!["commit-tree".to_string(), tree, "-m".into(), message];
            if let Some(head) = head {
                args.push("-p".into());
                args.push(head);
            }
            let args_ref: Vec<&str> = args.iter().map(String::as_str).collect();
            let commit = self
                .git_env(
                    &args_ref,
                    &[
                        ("GIT_AUTHOR_NAME", AUTHOR_NAME),
                        ("GIT_AUTHOR_EMAIL", AUTHOR_EMAIL),
                        ("GIT_COMMITTER_NAME", AUTHOR_NAME),
                        ("GIT_COMMITTER_EMAIL", AUTHOR_EMAIL),
                    ],
                )
                .await?;
            // Keep this index as the next snapshot's stat cache. Concurrent
            // snapshots each rename a complete index, so the last one wins.
            tokio::fs::rename(&index, persistent).await.with_context(|| format!("keep snapshot index {}", persistent.display()))?;
            Ok(commit)
        }
        .await
    }

    /// Whether sparse checkout can explain a failed staging step: the
    /// snapshot index holds skip-worktree entries, or sparse checkout is
    /// configured (its patterns can also exclude untracked files before any
    /// entry is marked). A repository git cannot read answers `false`, so
    /// the original error stands.
    async fn sparse_checkout_in_play(&self, env: &[(&str, &str)]) -> bool {
        if let Ok(listing) = self.git_env(&["ls-files", "-t", "-z"], env).await
            && listing.split('\0').any(|record| record.starts_with("S "))
        {
            return true;
        }
        self.config_get("core.sparseCheckout")
            .await
            .is_some_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1"))
    }

    /// Make the snapshot index track the same ignored files as the user's
    /// index: an earlier snapshot may hold a file that is ignored now, and
    /// the user may have force-added an ignored file since.
    async fn match_tracked_ignored_files(&self, env: &[(&str, &str)]) -> Result<()> {
        let list = ["ls-files", "-z", "-c", "-i", "--exclude-standard"];
        let (snapshot, user) = tokio::join!(self.git_env(&list, env), self.git(&list));
        let snapshot = snapshot?;
        let user = user?;
        let snapshot = snapshot.split('\0').filter(|path| !path.is_empty()).collect::<std::collections::HashSet<_>>();
        let user = user.split('\0').filter(|path| !path.is_empty()).collect::<std::collections::HashSet<_>>();
        let stale = snapshot.difference(&user).map(|path| format!(":(literal){path}")).collect::<Vec<_>>();
        if !stale.is_empty() {
            let mut rm = vec!["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--"];
            rm.extend(stale.iter().map(String::as_str));
            self.git_env(&rm, env).await?;
        }
        // A tracked file deleted from disk cannot be force-added; leaving it
        // out records the deletion, as `add -A` does for every other file.
        let forced = user
            .difference(&snapshot)
            .filter(|path| self.workdir.join(path).symlink_metadata().is_ok())
            .map(|path| format!(":(literal){path}"))
            .collect::<Vec<_>>();
        if !forced.is_empty() {
            let mut add = vec!["add", "-f", "--"];
            add.extend(forced.iter().map(String::as_str));
            self.git_env(&add, env).await?;
        }
        Ok(())
    }

    /// Replace the snapshot index's entries outside `prefix` (a folder of
    /// the repository, ending in `/`) with the user's index's: a snapshot
    /// re-reads only its own folder, so a kept index would otherwise freeze
    /// everything else. Runs at the top level, where index paths are full.
    async fn copy_user_entries_outside(&self, prefix: &str, env: &[(&str, &str)]) -> Result<()> {
        let list = ["ls-files", "-s", "-z", "--full-name"];
        let (snapshot, user) = tokio::join!(self.git_env(&list, env), self.git(&list));
        let (snapshot, user) = (snapshot?, user?);
        // `<mode> <object> <stage>\t<path>` records, grouped by path.
        let outside = |listing: &str| {
            let mut entries = std::collections::BTreeMap::<String, Vec<String>>::new();
            for record in listing.split('\0').filter(|record| !record.is_empty()) {
                if let Some((_, path)) = record.split_once('\t')
                    && !path.starts_with(prefix)
                {
                    entries.entry(path.to_string()).or_default().push(record.to_string());
                }
            }
            entries
        };
        let (snapshot, user) = (outside(&snapshot), outside(&user));
        let mut input = String::new();
        for (path, records) in &snapshot {
            if user.get(path) != Some(records) {
                // Mode 0 removes every stage of the path.
                let object = records[0].split(' ').nth(1).unwrap_or_default();
                input.push_str(&format!("0 {object}\t{path}\0"));
            }
        }
        for (path, records) in &user {
            if snapshot.get(path) != Some(records) {
                for record in records {
                    input.push_str(record);
                    input.push('\0');
                }
            }
        }
        if input.is_empty() {
            return Ok(());
        }
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(&self.workdir).args(["update-index", "-z", "--index-info"]);
        cmd.envs(self.env.iter().map(|(k, v)| (k, v)));
        cmd.envs(env.iter().copied());
        cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(spawn_error)?;
        let mut stdin = child.stdin.take().context("git stdin")?;
        tokio::io::AsyncWriteExt::write_all(&mut stdin, input.as_bytes()).await.context("write git index info")?;
        drop(stdin);
        let out = child.wait_with_output().await.map_err(spawn_error)?;
        if !out.status.success() {
            return Err(anyhow!("git update-index --index-info failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(())
    }

    /// Untracked files and wholly untracked directories (as `git status`
    /// collapses them) of `SNAPSHOT_SKIP_BYTES` or more. Sizing stops at the
    /// limit, so a huge directory costs about as much as a small one.
    async fn large_untracked(&self, exclude: &[String]) -> Result<Vec<SkippedPath>> {
        let excludes = exclude_pathspecs(exclude);
        let mut args = vec!["ls-files", "-z", "-o", "--directory", "--exclude-standard"];
        if !excludes.is_empty() {
            args.extend(["--", "."]);
            args.extend(excludes.iter().map(String::as_str));
        }
        let out = self.git(&args).await?;
        let workdir = self.workdir.clone();
        let entries = out.split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect::<Vec<_>>();
        tokio::task::spawn_blocking(move || {
            entries
                .into_iter()
                .filter_map(|entry| {
                    let path = entry.trim_end_matches('/').to_string();
                    let bytes = size_up_to(&workdir.join(&path), SNAPSHOT_SKIP_BYTES);
                    (bytes >= SNAPSHOT_SKIP_BYTES).then_some(SkippedPath { path, bytes })
                })
                .collect()
        })
        .await
        .context("size untracked files")
    }

    /// Paths a snapshot left out (see `snapshot`), from its commit message.
    pub async fn snapshot_skipped(&self, commit: &str) -> Result<Vec<String>> {
        let message = self.git(&["log", "--no-show-signature", "-1", "--format=%B", commit]).await?;
        Ok(message
            .lines()
            .filter_map(|line| line.strip_prefix(SKIPPED_TRAILER))
            .map(|rest| rest.rsplit_once(" (").map_or(rest, |(path, _)| path).to_string())
            .collect())
    }

    /// Point `name` at `commit`. Callers write Koko's own refs here
    /// (checkpoint, transfer, recovery, safety, and branches Koko creates
    /// for a thread), so repository hooks do not run: see
    /// [`NO_HOOKS_CONFIG`].
    pub async fn update_ref(&self, name: &str, commit: &str) -> Result<()> {
        self.git(&["-c", NO_HOOKS_CONFIG, "update-ref", name, commit]).await.map(|_| ())
    }

    /// Delete one of Koko's own refs, without running repository hooks
    /// (see [`Repo::update_ref`]). A ref that is already gone is fine.
    pub async fn delete_ref(&self, name: &str) -> Result<()> {
        let _ = self.git(&["-c", NO_HOOKS_CONFIG, "update-ref", "-d", name]).await;
        Ok(())
    }

    /// Reset the working tree and index to exactly the snapshot. Untracked,
    /// non-ignored files that are not in the snapshot are removed.
    /// Paths the snapshot left out for their size, and untracked paths that
    /// are that large now, are kept. Ignored files staged since the
    /// snapshot (force-added during the turn) are kept too: the snapshot
    /// never held them, so they become untracked again instead of being
    /// deleted with the rest of the index.
    pub async fn restore(&self, commit: &str) -> Result<()> {
        let (skipped, large) = tokio::join!(self.snapshot_skipped(commit), self.large_untracked(&[]));
        let mut keep = skipped?;
        keep.extend(large?.into_iter().map(|entry| entry.path));
        self.keep_staged_ignored_files(commit, None).await?;
        self.unlink_restore_links(commit, None, &keep).await?;
        self.git(&["read-tree", "--reset", "-u", commit]).await?;
        let excludes = keep.iter().map(|path| format!(":(exclude,literal){path}")).collect::<Vec<_>>();
        let mut clean = vec!["clean", "-fd", "--", "."];
        clean.extend(excludes.iter().map(String::as_str));
        self.git(&clean).await?;
        Ok(())
    }

    /// `restore`, leaving `exclude` (paths relative to the workdir) untouched.
    /// `read-tree --reset` cannot exclude, so this restores through pathspecs.
    pub async fn restore_excluding(&self, commit: &str, exclude: &[String]) -> Result<()> {
        if exclude.is_empty() {
            return self.restore(commit).await;
        }
        let (skipped, large) = tokio::join!(self.snapshot_skipped(commit), self.large_untracked(exclude));
        let mut keep = skipped?;
        keep.extend(large?.into_iter().map(|entry| entry.path));
        self.keep_staged_ignored_files(commit, Some(exclude)).await?;
        self.unlink_restore_links(commit, Some(exclude), &keep).await?;
        let mut excludes = keep.iter().map(|path| format!(":(exclude,literal){path}")).collect::<Vec<_>>();
        excludes.extend(exclude_pathspecs(exclude));
        // The full checkout step fails with a pathspec error when its scope
        // holds no file at all: an empty commit, or a sparse checkout that
        // excludes every tracked path. Git itself confirms the scope first;
        // when it is empty there is nothing to check out, so skip the step
        // and still clean untracked files. A commit git cannot read errors
        // here, before anything changes, with its real reason.
        let mut excluded: Vec<String> = keep.iter().map(|path| path.trim_end_matches('/').to_string()).collect();
        excluded.extend(exclude.iter().map(|path| path.trim_end_matches('/').to_string()));
        if self.restore_scope_has_paths(commit, &excluded).await? {
            let source = format!("--source={commit}");
            let mut args = vec!["restore", source.as_str(), "--staged", "--worktree", "--", "."];
            args.extend(excludes.iter().map(String::as_str));
            self.git(&args).await?;
        }
        let mut clean = vec!["clean", "-fd", "--", "."];
        clean.extend(excludes.iter().map(String::as_str));
        self.git(&clean).await?;
        Ok(())
    }

    /// Remove link components on paths the restore is about to write or
    /// delete, so git never follows one out of the project. A symlink is
    /// already safe: git unlinks it instead of following it, and `clean`
    /// removes only the link. A Windows junction is not: git sees an
    /// ordinary directory there, so checking out or deleting a tracked
    /// path below a junction writes or deletes in the junction target,
    /// outside the project. `clean` alone does not traverse junctions,
    /// but the checkout steps before it have no such guard. std reports
    /// junctions as symlinks, so one check covers both. Only the link
    /// itself goes; the restore then recreates the real path from the
    /// snapshot, and a link the snapshot holds comes back as a link.
    /// Ignored trees are never listed here, so links inside them (a
    /// package manager's junctions, say) stay. Kept and excluded paths
    /// stay too, matching what the restore leaves alone. A plain file
    /// where the snapshot holds a folder stops the walk for that path:
    /// there is no link below it to remove, and looking further only
    /// fails with ENOTDIR before git can replace the file. `None` covers
    /// the whole repository for tracked paths, since the plain restore
    /// resets the whole index; untracked paths and the excluding form
    /// cover only this folder, matching their `clean` and pathspecs.
    /// A failure aborts the restore before git changes anything.
    async fn unlink_restore_links(&self, commit: &str, exclude: Option<&[String]>, keep: &[String]) -> Result<()> {
        let location = self.git(&["rev-parse", "--show-toplevel", "--show-prefix"]).await?;
        let mut lines = location.lines();
        let toplevel = PathBuf::from(lines.next().unwrap_or_default());
        let prefix = lines.next().unwrap_or_default().to_string();
        let top = Repo { workdir: toplevel.clone(), env: self.env.clone() };
        let ls_tree = ["ls-tree", "-r", "-z", "--name-only", commit];
        let (in_commit, in_index, untracked) = tokio::try_join!(
            top.git(&ls_tree),
            top.git(&["ls-files", "-z"]),
            top.git(&["ls-files", "-z", "-o", "--directory", "--exclude-standard"]),
        )?;
        let spared = keep
            .iter()
            .chain(exclude.unwrap_or_default())
            .map(|path| format!("{prefix}{}", path.trim_end_matches('/')))
            .collect::<Vec<_>>();
        let under = |path: &str, roots: &[String]| roots.iter().any(|root| path == root || path.starts_with(&format!("{root}/")));
        let mut seen = std::collections::HashSet::new();
        let mut paths = Vec::new();
        for (listing, tracked) in [(&in_commit, true), (&in_index, true), (&untracked, false)] {
            for path in listing.split('\0').filter(|path| !path.is_empty()) {
                let path = path.trim_end_matches('/');
                let in_scope = if tracked && exclude.is_none() { true } else { path.starts_with(&prefix) };
                if in_scope && !under(path, &spared) && seen.insert(path.to_string()) {
                    paths.push(path.to_string());
                }
            }
        }
        tokio::task::spawn_blocking(move || {
            let mut removed = std::collections::HashSet::new();
            for path in &paths {
                let mut rel = String::new();
                for part in path.split('/') {
                    if !rel.is_empty() {
                        rel.push('/');
                    }
                    rel.push_str(part);
                    if under(&rel, &spared) || removed.contains(&rel) {
                        break;
                    }
                    let full = toplevel.join(&rel);
                    match std::fs::symlink_metadata(&full) {
                        Ok(meta) if meta.file_type().is_symlink() => {
                            // The link itself only. A Windows junction is a
                            // directory link: remove_dir unlinks it without
                            // touching its target.
                            std::fs::remove_file(&full)
                                .or_else(|_| std::fs::remove_dir(&full))
                                .with_context(|| format!("remove link {rel} before restore"))?;
                            removed.insert(rel);
                            break;
                        }
                        // Nothing below a non-directory can be a link.
                        // Stopping here lets git replace a plain file
                        // that took a snapshot folder's place.
                        Ok(meta) if !meta.is_dir() => break,
                        Ok(_) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                        Err(error) => return Err(error).with_context(|| format!("look at {rel} before restore")),
                    }
                }
            }
            Ok(())
        })
        .await
        .context("unlink restore links")?
    }

    /// Unstage ignored files that are staged now but absent from `commit`,
    /// so the restore leaves them on disk as plain ignored files. Both
    /// restore forms delete index entries the snapshot does not hold, and
    /// `clean` without `-x` then leaves ignored files alone, so unstaging
    /// first is the whole protection. `None` covers the whole repository
    /// (the plain restore resets the whole index, even from a folder);
    /// `Some(exclude)` covers only this folder minus `exclude`, matching
    /// what the pathspec restore would delete. A failure here aborts the
    /// restore before anything is deleted, instead of reporting success
    /// after losing the file.
    async fn keep_staged_ignored_files(&self, commit: &str, exclude: Option<&[String]>) -> Result<()> {
        let location = self.git(&["rev-parse", "--show-toplevel", "--show-prefix"]).await?;
        let mut lines = location.lines();
        let toplevel = PathBuf::from(lines.next().unwrap_or_default());
        let prefix = lines.next().unwrap_or_default();
        let top = Repo { workdir: toplevel, env: self.env.clone() };
        let ls_tree = ["ls-tree", "-r", "-z", "--name-only", commit];
        let (staged, in_commit) = tokio::try_join!(top.git(&["ls-files", "-z", "-c", "-i", "--exclude-standard"]), top.git(&ls_tree))?;
        let in_commit = in_commit.split('\0').filter(|path| !path.is_empty()).collect::<std::collections::HashSet<_>>();
        let excluded = exclude.unwrap_or_default().iter().map(|path| format!("{prefix}{}", path.trim_end_matches('/'))).collect::<Vec<_>>();
        let mut seen = std::collections::HashSet::new();
        let keep = staged
            .split('\0')
            .filter(|path| !path.is_empty() && seen.insert(*path))
            .filter(|path| !in_commit.contains(path))
            .filter(|path| exclude.is_none() || path.starts_with(prefix))
            .filter(|path| !excluded.iter().any(|entry| *path == entry || path.starts_with(&format!("{entry}/"))))
            .map(|path| format!(":(literal){path}"))
            .collect::<Vec<_>>();
        if keep.is_empty() {
            return Ok(());
        }
        let mut rm = vec!["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--"];
        rm.extend(keep.iter().map(String::as_str));
        top.git(&rm).await?;
        Ok(())
    }

    /// Whether restoring `commit` into this folder (leaving out `excluded`)
    /// has any path to check out: a path in the commit or the index that is
    /// neither excluded nor held out of the checkout by sparse checkout
    /// (skip-worktree). Paths are read relative to this folder, which may be
    /// a subfolder of the repository.
    async fn restore_scope_has_paths(&self, commit: &str, excluded: &[String]) -> Result<bool> {
        let ls_tree = ["ls-tree", "-r", "-z", "--name-only", commit];
        let (prefix, source, index) =
            tokio::try_join!(self.git(&["rev-parse", "--show-prefix"]), self.git(&ls_tree), self.git(&["ls-files", "-t", "-z"]))?;
        let in_scope = |path: &str| !excluded.iter().any(|entry| path == entry || path.starts_with(&format!("{entry}/")));
        let mut skip_worktree = std::collections::HashSet::new();
        for record in index.split('\0').filter(|record| !record.is_empty()) {
            let Some((tag, path)) = record.split_once(' ') else { continue };
            if tag == "S" {
                skip_worktree.insert(path);
            } else if in_scope(path) {
                return Ok(true);
            }
        }
        Ok(source
            .split('\0')
            .filter(|path| !path.is_empty())
            .filter_map(|path| path.strip_prefix(prefix.as_str()))
            .any(|path| in_scope(path) && !skip_worktree.contains(path)))
    }

    pub async fn diff(&self, from: &str, to: &str) -> Result<Diff> {
        self.diff_with_options(from, to, true, None).await
    }

    /// Diff two snapshots, optionally omitting the unified patch or limiting it
    /// to one repository-relative path. Metadata is always returned.
    pub async fn diff_with_options(&self, from: &str, to: &str, include_patch: bool, path: Option<&str>) -> Result<Diff> {
        self.diff_prefixed(from, to, include_patch, path, None).await
    }

    /// `diff_with_options` for a repository inside a larger folder: with
    /// `prefix` (`api`), file paths and patch headers are relative to that
    /// folder (`api/src/x.rs`). `path` stays relative to this repository.
    pub async fn diff_prefixed(&self, from: &str, to: &str, include_patch: bool, path: Option<&str>, prefix: Option<&str>) -> Result<Diff> {
        // Read at call time: the branch this worktree is actually on now,
        // which may not be the one the caller recorded for it.
        let head = self.head_state().await;
        let prefix = prefix.map(|p| p.trim_matches('/')).filter(|p| !p.is_empty() && *p != ".");
        let src_prefix = prefix.map(|p| format!("--src-prefix=a/{p}/"));
        let dst_prefix = prefix.map(|p| format!("--dst-prefix=b/{p}/"));
        let args = |mode: &'static str| {
            let mut args = vec!["-c", QUOTE_PATH_OFF, "diff", mode, "-M"];
            if mode == "--no-color"
                && let (Some(src), Some(dst)) = (&src_prefix, &dst_prefix)
            {
                args.extend([src.as_str(), dst.as_str()]);
            }
            args.extend([from, to]);
            if let Some(path) = path {
                args.extend(["--", path]);
            }
            args
        };
        let numstat_args = args("--numstat");
        let status_args = args("--name-status");
        let (numstat, status) = tokio::try_join!(self.git(&numstat_args), self.git(&status_args))?;
        let mut patch = if include_patch {
            legacy_encoding::decode_patch(&self.git_env_bytes(&args("--no-color"), &[]).await?).trim_end().to_string()
        } else {
            String::new()
        };
        let patch_truncated = truncate_utf8(&mut patch, MAX_PATCH_BYTES);

        let mut files: Vec<FileChange> = parse_name_status(&status)
            .into_iter()
            .map(|change| FileChange {
                generated: generated::is_generated(&change.path, change.old_path.as_deref(), None),
                path: change.path,
                old_path: change.old_path,
                status: change.status,
                additions: 0,
                deletions: 0,
                binary: false,
                repo: None,
            })
            .collect();
        for line in numstat.lines() {
            let mut parts = line.split('\t');
            let add = parts.next().unwrap_or("-");
            let del = parts.next().unwrap_or("-");
            let rest = parts.next().unwrap_or("");
            // Renames appear as "old => new" or "{a => b}/x" in numstat; match on the new path.
            let path = numstat_new_path(rest);
            if let Some(f) = files.iter_mut().find(|f| f.path == path || f.path.ends_with(&path)) {
                if add == "-" {
                    f.binary = true;
                } else {
                    f.additions = add.parse().unwrap_or(0);
                    f.deletions = del.parse().unwrap_or(0);
                }
            }
        }
        // Header-marker classification reads the file heads at the diff's two
        // ends (paths are still repository-relative here). A failure leaves
        // the path-based flags standing; classification never fails a diff.
        self.mark_generated_headers(&mut files, from, to).await;
        if let Some(prefix) = prefix {
            for file in &mut files {
                file.path = format!("{prefix}/{}", file.path);
                if let Some(old) = file.old_path.as_mut() {
                    *old = format!("{prefix}/{old}");
                }
            }
        }
        Ok(Diff { from: from.into(), to: to.into(), files, patch, patch_truncated, repos: Vec::new(), base: None, head: Some(head) })
    }

    /// Inspect a blob at `rev:path`: OID, exact byte size, and up to `header_bytes`
    /// leading bytes. Returns `Ok(None)` when the path does not exist at `rev` or
    /// is not a blob.
    pub async fn blob_info(&self, rev: &str, path: &str, header_bytes: usize) -> Result<Option<BlobInfo>, BlobReadError> {
        let Some((oid, size)) = self.resolve_blob(rev, path).await? else {
            return Ok(None);
        };
        let header = if header_bytes > 0 && size > 0 {
            let mut bytes = self.read_blob_bounded(&oid, header_bytes.min(size as usize)).await?;
            bytes.truncate(header_bytes);
            bytes
        } else {
            Vec::new()
        };
        Ok(Some(BlobInfo { oid, size, header }))
    }

    /// Read a blob at `rev:path` in full when its size is at most `max_bytes`.
    /// Returns `Ok(None)` when the path does not exist at `rev` or is not a blob.
    pub async fn blob_bytes(&self, rev: &str, path: &str, max_bytes: usize) -> Result<Option<BlobData>, BlobReadError> {
        let Some((oid, size)) = self.resolve_blob(rev, path).await? else {
            return Ok(None);
        };
        if size > max_bytes as u64 {
            return Err(BlobReadError::TooLarge { size });
        }
        let bytes = self.read_blob_bounded(&oid, max_bytes).await?;
        if bytes.len() as u64 > max_bytes as u64 {
            return Err(BlobReadError::TooLarge { size: bytes.len() as u64 });
        }
        Ok(Some(BlobData { oid, size, bytes }))
    }

    async fn resolve_blob(&self, rev: &str, path: &str) -> Result<Option<(String, u64)>, BlobReadError> {
        if !is_valid_oid(rev) || !is_safe_blob_path(path) {
            return Err(BlobReadError::InvalidArg);
        }
        let spec = format!("{rev}:{path}");
        let mut cmd = git_command().map_err(|error| BlobReadError::Failed(error.to_string()))?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C")
            .arg(&self.workdir)
            .args(["cat-file", "--batch-check=%(objecttype) %(objectname) %(objectsize)"])
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| BlobReadError::Failed(e.to_string()))?;
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(spec.as_bytes()).await;
            let _ = stdin.write_all(b"\n").await;
            let _ = stdin.shutdown().await;
        }
        let output = match tokio::time::timeout(PLUMBING_TIMEOUT, child.wait_with_output()).await {
            Ok(Ok(out)) => out,
            Ok(Err(e)) => return Err(BlobReadError::Failed(e.to_string())),
            Err(_) => return Err(BlobReadError::Failed("git cat-file timed out".into())),
        };
        if !output.status.success() {
            return Err(BlobReadError::Failed(String::from_utf8_lossy(&output.stderr).trim().to_string()));
        }
        let line = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if line.ends_with(" missing") || line.is_empty() {
            return Ok(None);
        }
        let mut parts = line.split_whitespace();
        let (Some(kind), Some(oid), Some(size_str)) = (parts.next(), parts.next(), parts.next()) else {
            return Ok(None);
        };
        if kind != "blob" || !is_valid_oid(oid) {
            return Ok(None);
        }
        let size = size_str.parse::<u64>().map_err(|_| BlobReadError::Failed("invalid blob size".into()))?;
        Ok(Some((oid.to_string(), size)))
    }

    async fn read_blob_bounded(&self, oid: &str, limit: usize) -> Result<Vec<u8>, BlobReadError> {
        use tokio::io::AsyncReadExt;
        let mut cmd = git_command().map_err(|error| BlobReadError::Failed(error.to_string()))?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C")
            .arg(&self.workdir)
            .args(["cat-file", "blob", oid])
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| BlobReadError::Failed(e.to_string()))?;
        let mut stdout = child.stdout.take().ok_or_else(|| BlobReadError::Failed("missing stdout".into()))?;
        let mut buf = Vec::new();
        let read_fut = async {
            let mut limited = (&mut stdout).take((limit.saturating_add(1)) as u64);
            limited.read_to_end(&mut buf).await
        };
        let read_res = tokio::time::timeout(PLUMBING_TIMEOUT, read_fut).await;
        drop(stdout);
        let _ = child.kill().await;
        let _ = child.wait().await;
        match read_res {
            Ok(Ok(_)) => Ok(buf),
            Ok(Err(e)) => Err(BlobReadError::Failed(e.to_string())),
            Err(_) => Err(BlobReadError::Failed("git cat-file timed out".into())),
        }
    }

    /// Flag files whose head carries a generated-code marker: one
    /// `git grep` per diff end over the files the name rule left unflagged,
    /// keeping only matches inside the header window. Deleted files are read
    /// at `from` (under their old name), everything else at `to`.
    async fn mark_generated_headers(&self, files: &mut [FileChange], from: &str, to: &str) {
        use std::collections::HashSet;
        let mut at_to: Vec<String> = Vec::new();
        let mut at_from: Vec<String> = Vec::new();
        for file in files.iter() {
            if file.generated || file.binary {
                continue;
            }
            if file.status == FileStatus::Deleted {
                at_from.push(file.old_path.clone().unwrap_or_else(|| file.path.clone()));
            } else {
                at_to.push(file.path.clone());
            }
        }
        let mut marked: HashSet<String> = HashSet::new();
        for (reference, paths) in [(to, at_to), (from, at_from)] {
            for chunk in paths.chunks(100) {
                let mut args: Vec<&str> = vec!["-c", QUOTE_PATH_OFF, "grep", "-n", "-I", "-i", "-E"];
                for pattern in generated::GENERATED_HEADER_GREP_PATTERNS {
                    args.extend(["-e", pattern]);
                }
                args.push(reference);
                args.push("--");
                args.extend(chunk.iter().map(String::as_str));
                let Ok(out) = self.output(&args).await else { continue };
                // `git grep` exits 1 when nothing matches; that is an answer, not a failure.
                if !out.success && out.stdout.is_empty() {
                    continue;
                }
                for line in out.stdout.lines() {
                    let Some(rest) = line.strip_prefix(&format!("{reference}:")) else { continue };
                    for path in chunk {
                        let Some(after) = rest.strip_prefix(&format!("{path}:")) else { continue };
                        let Some((number, content)) = after.split_once(':') else { continue };
                        if number.parse::<u32>().is_ok_and(|n| n <= generated::GENERATED_HEADER_LINES)
                            && generated::is_generated_header_line(content)
                        {
                            marked.insert(path.clone());
                        }
                    }
                }
            }
        }
        if marked.is_empty() {
            return;
        }
        for file in files.iter_mut() {
            let head_path = if file.status == FileStatus::Deleted { file.old_path.as_deref().unwrap_or(&file.path) } else { &file.path };
            if marked.contains(head_path) {
                file.generated = true;
            }
        }
    }

    // ---- state queries used by delegated-worktree cleanup ----

    /// Whether the working tree has no changes, counting untracked files
    /// (ignored files do not count). Display settings that hide untracked
    /// files or submodule changes never make a dirty tree read as clean:
    /// this decides whether a checkout may move, so it looks at the real
    /// state. Bounded like the other probes around creation: a hung status
    /// (a stuck file-system monitor, say) must not hold a checkout failure
    /// path, or the queue behind it, forever.
    pub async fn is_clean(&self) -> Result<bool> {
        let args = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"];
        Ok(self.git_checked(&args, std::time::Duration::from_secs(120)).await?.stdout.is_empty())
    }

    /// Branch tips, the current branch and `origin/HEAD` in one git call that
    /// gives up after `timeout`.
    pub async fn ref_tips(&self, timeout: std::time::Duration) -> Result<RefTips> {
        let out = self
            .output_with(
                &["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)%00%(symref)", "refs/heads", "refs/remotes/origin/HEAD"],
                &[],
                Some(timeout),
            )
            .await?;
        if !out.success {
            return Err(anyhow!("git for-each-ref failed: {}", out.stderr));
        }
        let mut tips = RefTips::default();
        for line in out.stdout.lines() {
            let mut fields = line.split('\0');
            let (Some(head), Some(name), Some(sha)) = (fields.next(), fields.next(), fields.next()) else { continue };
            let symref = fields.next().unwrap_or_default();
            if name == "refs/remotes/origin/HEAD" {
                tips.origin_default = symref.strip_prefix("refs/remotes/origin/").filter(|name| !name.is_empty()).map(str::to_owned);
            } else if let Some(branch) = name.strip_prefix("refs/heads/") {
                if head == "*" {
                    tips.current = Some(branch.to_owned());
                }
                tips.branches.insert(branch.to_owned(), sha.to_owned());
            }
        }
        Ok(tips)
    }

    /// `status_porcelain` for a read that runs beside the user's own git: it
    /// never takes `index.lock` to refresh the index (`GIT_OPTIONAL_LOCKS=0`)
    /// and gives up after `timeout`.
    pub async fn status_porcelain_unlocked(&self, exclude: &[String], timeout: std::time::Duration) -> Result<Vec<String>> {
        let excludes = exclude_pathspecs(exclude);
        let mut args = vec!["-c", QUOTE_PATH_OFF, "status", "--porcelain", "--", "."];
        args.extend(excludes.iter().map(String::as_str));
        let out = self.output_with(&args, &[("GIT_OPTIONAL_LOCKS", "0")], Some(timeout)).await?;
        if !out.success {
            return Err(anyhow!("git status failed: {}", out.stderr));
        }
        Ok(out.stdout.lines().filter(|line| !line.is_empty()).map(str::to_string).collect())
    }

    /// `git status --porcelain` lines, leaving out `exclude` (paths relative to
    /// the workdir, such as the nested repositories of a group folder). Like
    /// `is_clean`, settings that hide untracked files or submodule changes
    /// do not apply: callers decide whether a checkout is clean or changed.
    pub async fn status_porcelain(&self, exclude: &[String]) -> Result<Vec<String>> {
        let excludes = exclude_pathspecs(exclude);
        let mut args =
            vec!["-c", QUOTE_PATH_OFF, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none", "--", "."];
        args.extend(excludes.iter().map(String::as_str));
        Ok(self.git(&args).await?.lines().filter(|line| !line.is_empty()).map(str::to_string).collect())
    }

    /// Whether merging `theirs` into `ours` would conflict, without touching
    /// the working tree (`git merge-tree --write-tree`, git 2.38 or newer).
    pub async fn merge_tree_check(&self, ours: &str, theirs: &str) -> Result<MergeCheck> {
        let out = self.output(&["-c", QUOTE_PATH_OFF, "merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs]).await?;
        if out.success {
            return Ok(MergeCheck::Clean);
        }
        // Exit status 1 with a tree id first: the merge conflicts.
        let mut lines = out.stdout.lines();
        let tree = lines.next().unwrap_or_default();
        if !tree.is_empty() && tree.chars().all(|c| c.is_ascii_hexdigit()) {
            let mut paths: Vec<String> = lines.filter(|line| !line.is_empty()).map(str::to_string).collect();
            paths.dedup();
            return Ok(MergeCheck::Conflicts(paths));
        }
        if out.stderr.contains("usage:") || out.stderr.contains("unknown option") {
            return Ok(MergeCheck::Unknown);
        }
        Err(anyhow!("git merge-tree failed: {}", out.stderr))
    }

    /// Whether `ancestor` is reachable from `descendant` (`git merge-base
    /// --is-ancestor`). An unknown revision is an error, not `false`.
    pub async fn is_ancestor(&self, ancestor: &str, descendant: &str) -> Result<bool> {
        let out = self.output_with(&["merge-base", "--is-ancestor", ancestor, descendant], &[], Some(PLUMBING_TIMEOUT)).await?;
        match out.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(anyhow!("git merge-base --is-ancestor failed: {}", out.stderr)),
        }
    }

    /// How `branch`'s work is proven contained in `target`, if it is.
    ///
    /// Ancestry is only the plainest landing: a branch whose commits were
    /// rebase-merged, cherry-picked or squash-merged has a tip that is not
    /// reachable from the target, yet every change is already there. Two
    /// content proofs widen the verdict, and both are conservative — any
    /// doubt returns `None` (not landed), never a guess from names or
    /// subjects:
    ///
    /// - Tree containment: merging the branch into the target would change
    ///   nothing (the merge result tree is the target's tree). This covers
    ///   squash landings and clean rebase/cherry-pick landings, and it
    ///   rejects a landing that was later reverted, because reintroducing
    ///   the branch would change the tree again.
    /// - Patch equivalence: when that merge conflicts only because the
    ///   target has since edited the landed lines, every branch commit must
    ///   have a patch-equivalent commit in the target (`git cherry`).
    ///   Branches with merge commits or binary changes, and histories past
    ///   the work bounds below, skip this proof.
    ///
    /// An unknown revision is an error, matching `is_ancestor`.
    pub async fn branch_landing(&self, branch: &str, target: &str) -> Result<Option<Landing>> {
        if self.is_ancestor(branch, target).await? {
            return Ok(Some(Landing::Ancestor));
        }
        // Unrelated histories have no merge base and no containment proof.
        let Ok(base) = self.merge_base(branch, target).await else { return Ok(None) };
        let out = self.output(&["merge-tree", "--write-tree", "--no-messages", target, branch]).await?;
        let tree = out.stdout.lines().next().unwrap_or_default().trim();
        let tree_ok = !tree.is_empty() && tree.chars().all(|c| c.is_ascii_hexdigit());
        if out.success && tree_ok {
            let target_tree = self.git(&["rev-parse", &format!("{target}^{{tree}}")]).await?;
            return Ok((tree == target_tree.trim()).then_some(Landing::TreeContained));
        }
        if !tree_ok {
            // No tree id: this git cannot run the proof (older than 2.38),
            // or the merge failed outright. Either way, not landed.
            return Ok(None);
        }
        // Exit status 1 with a tree id first: the merge conflicts. Fall
        // through to patch equivalence; a clean merge that would change the
        // target tree already returned `None` above, which is what rejects
        // reverted landings and branches with extra unlanded commits.
        let range = format!("{base}..{branch}");
        let count: usize = self.git(&["rev-list", "--count", &range]).await?.trim().parse().unwrap_or(usize::MAX);
        if count == 0 || count > MAX_LANDING_BRANCH_COMMITS {
            return Ok(None);
        }
        let merges: usize = self.git(&["rev-list", "--count", "--merges", &range]).await?.trim().parse().unwrap_or(usize::MAX);
        if merges > 0 {
            return Ok(None);
        }
        let target_count: usize =
            self.git(&["rev-list", "--count", &format!("{base}..{target}")]).await?.trim().parse().unwrap_or(usize::MAX);
        if target_count > MAX_LANDING_TARGET_COMMITS {
            return Ok(None);
        }
        // Patch ids cannot prove binary content, so a branch touching binary
        // files relies on tree containment alone.
        let numstat = self.git(&["diff", "--numstat", &base, branch]).await?;
        if numstat.lines().any(|line| line.starts_with("-\t-")) {
            return Ok(None);
        }
        let cherry = self.git(&["cherry", target, branch]).await?;
        let lines: Vec<&str> = cherry.lines().filter(|line| !line.trim().is_empty()).collect();
        if lines.len() != count {
            return Ok(None);
        }
        Ok(lines.iter().all(|line| line.starts_with('-')).then_some(Landing::PatchEquivalent))
    }

    /// Delete a branch proven landed in `target` by `branch_landing`.
    ///
    /// `git branch -d` only accepts ancestry, so a branch landed by rebase,
    /// cherry-pick or squash needs the force form — used here only after
    /// the content proof passes and the tip is re-checked unchanged, so the
    /// deleted tip is exactly the proven one. `branch -D` still refuses a
    /// branch checked out in any worktree.
    pub async fn delete_branch_landed(&self, branch: &str, target: &str) -> Result<Landing> {
        let tip = self.rev_parse(branch).await?;
        let landing = self.branch_landing(branch, target).await?.ok_or_else(|| anyhow!("branch {branch} is not landed in {target}"))?;
        if self.rev_parse(branch).await? != tip {
            return Err(anyhow!("branch {branch} moved while its landing was being checked"));
        }
        match landing {
            Landing::Ancestor => self.delete_branch(branch, false).await?,
            Landing::TreeContained | Landing::PatchEquivalent => self.delete_branch(branch, true).await?,
        }
        Ok(landing)
    }

    /// The best common ancestor of two commits (`git merge-base`).
    pub async fn merge_base(&self, left: &str, right: &str) -> Result<String> {
        // Bounded like `is_ancestor`: a caller that gives up on the read
        // stops the git tree instead of leaving it running.
        Ok(self.git_checked(&["merge-base", left, right], PLUMBING_TIMEOUT).await?.stdout)
    }

    /// Resolve a revision to a full commit id.
    pub async fn rev_parse(&self, revision: &str) -> Result<String> {
        Ok(self.git_checked(&["rev-parse", "--verify", &format!("{revision}^{{commit}}")], PLUMBING_TIMEOUT).await?.stdout)
    }

    /// Delete a local branch. Without `force` git refuses unless it is merged.
    /// Bounded: this runs in checkout cleanup, where a hung git would keep
    /// holding the creation queue the timeout just freed.
    pub async fn delete_branch(&self, branch: &str, force: bool) -> Result<()> {
        self.git_checked(&["branch", if force { "-D" } else { "-d" }, "--", branch], PLUMBING_TIMEOUT).await.map(|_| ())
    }

    /// Undo a branch this call created for a worktree checkout that failed
    /// or was cancelled (#597). Deletes only when every check confirms it
    /// is still exactly that branch: the checkout folder is gone, the ref
    /// is not symbolic, no worktree has it checked out, and it still points
    /// at `expected`, the source commit it was created from. The delete
    /// itself is an expected-old-value ref update, so a branch moved in
    /// the race window survives. Any check that cannot confirm safety
    /// keeps the branch and returns `false`.
    pub async fn delete_created_branch(&self, branch: &str, expected: &str, dir: Option<&Path>) -> bool {
        if dir.is_some_and(Path::exists) {
            return false;
        }
        let reference = format!("refs/heads/{branch}");
        if self.git_checked(&["symbolic-ref", "-q", &reference], PLUMBING_TIMEOUT).await.is_ok() {
            return false;
        }
        if self.rev_parse(&reference).await.ok().as_deref() != Some(expected) {
            return false;
        }
        let Ok(worktrees) = self.git_checked(&["worktree", "list", "--porcelain"], PLUMBING_TIMEOUT).await else {
            return false;
        };
        if worktrees.stdout.lines().any(|line| line == format!("branch {reference}")) {
            return false;
        }
        // Koko created this branch and is undoing its own work, so the
        // delete runs no repository hooks (see `NO_HOOKS_CONFIG`).
        self.git_checked(&["-c", NO_HOOKS_CONFIG, "update-ref", "-d", &reference, expected], PLUMBING_TIMEOUT).await.is_ok()
    }

    /// Files and lines changed from `base` to `head` (binary files count as a file).
    pub async fn diffstat(&self, base: &str, head: &str) -> Result<DiffStat> {
        let numstat = self.git(&["diff", "--numstat", "-M", base, head]).await?;
        let mut stat = DiffStat::default();
        for line in numstat.lines() {
            let mut parts = line.split('\t');
            let (add, del) = (parts.next().unwrap_or("-"), parts.next().unwrap_or("-"));
            stat.files += 1;
            stat.additions += add.parse::<u32>().unwrap_or(0);
            stat.deletions += del.parse::<u32>().unwrap_or(0);
        }
        Ok(stat)
    }

    // ---- operations behind the Coordinator's git tool ----

    /// Run git and return what it printed, whether or not it succeeded.
    pub async fn output(&self, args: &[&str]) -> Result<GitOutput> {
        self.output_with(args, &[], None).await
    }

    /// Run git with extra environment and an optional time limit, and return what it printed.
    pub async fn output_env(&self, args: &[&str], env: &[(&str, &str)], timeout: Option<std::time::Duration>) -> Result<GitOutput> {
        self.output_with(args, env, timeout).await
    }

    /// Like [`Repo::output_env`], forwarding git progress lines to `progress` as they arrive.
    /// Dropping this future stops the whole git process tree.
    pub async fn output_env_progress(&self, args: &[&str], env: &[(&str, &str)], progress: CheckoutProgressCallback) -> Result<GitOutput> {
        self.output_with_progress(args, env, None, Some(progress)).await
    }

    async fn output_with(&self, args: &[&str], env: &[(&str, &str)], timeout: Option<std::time::Duration>) -> Result<GitOutput> {
        self.output_with_progress(args, env, timeout, None).await
    }

    async fn output_with_progress(
        &self,
        args: &[&str],
        env: &[(&str, &str)],
        timeout: Option<std::time::Duration>,
        progress: Option<CheckoutProgressCallback>,
    ) -> Result<GitOutput> {
        let mut cmd = git_command().map_err(spawn_error)?;
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(&self.workdir).args(args);
        cmd.envs(self.env.iter().map(|(k, v)| (k, v)));
        // Never wait for a person at a prompt or an editor.
        cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_EDITOR", "true");
        for (k, v) in env {
            cmd.env(k, v);
        }
        if progress.is_some() {
            // Git only reports checkout and fetch progress on a terminal, or
            // once this delay passes; zero makes it report from the start
            // even with stderr piped, which the callback parses.
            cmd.env("GIT_PROGRESS_DELAY", "0");
        }
        // The tree runner, not `cmd.output()`: past `timeout` (or on
        // cancellation) git's hooks and helpers are stopped with it, so a
        // timed-out command leaves no orphan processes behind.
        let out = match run_tree(cmd, timeout, progress).await {
            Ok(out) => out,
            Err(RunFailure::Spawn(error)) => return Err(spawn_error(error).into()),
            Err(RunFailure::TimedOut) => {
                return Err(GitTimedOut { args: args.join(" "), limit: timeout.unwrap_or_default() }.into());
            }
        };
        Ok(GitOutput {
            success: out.status.success(),
            code: out.status.code(),
            stdout: String::from_utf8_lossy(&out.stdout).trim_end().to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).trim_end().to_string(),
        })
    }

    /// Run git within `limit` and fail on a non-zero exit, with the same
    /// error shape as the unbounded [`Repo::git`] path.
    async fn git_checked(&self, args: &[&str], limit: std::time::Duration) -> Result<GitOutput> {
        let out = self.output_with(args, &[], Some(limit)).await?;
        if !out.success {
            return Err(anyhow!("git {} failed: {}", args.join(" "), out.stderr));
        }
        Ok(out)
    }

    /// Run a checkout command within `limit`. A timeout becomes the clear,
    /// retryable failure creation shows: the checkout was stopped, other
    /// chats can start, and trying again is the way forward. The caller's
    /// existing cleanup (branch and folder removal) runs after this
    /// returns, with the whole process tree already stopped.
    async fn checkout(&self, args: &[&str], limit: std::time::Duration) -> Result<()> {
        self.checkout_env(args, limit, &[], None).await.map(|_| ())
    }

    /// One checkout attempt with extra environment. The error keeps git's
    /// own words (the stall-retry caller reads them for the low-speed
    /// abort); a timeout becomes the same clear failure as [`Repo::checkout`].
    async fn checkout_env(
        &self,
        args: &[&str],
        limit: std::time::Duration,
        env: &[(&str, &str)],
        progress: Option<CheckoutProgressCallback>,
    ) -> Result<()> {
        let out = match self.output_with_progress(args, env, Some(limit), progress).await {
            Ok(out) => out,
            Err(error) if error.downcast_ref::<GitTimedOut>().is_some() => {
                let waited = if limit.as_secs() >= 60 {
                    format!("{} minutes", limit.as_secs() / 60)
                } else {
                    format!("{} seconds", limit.as_secs())
                };
                return Err(error.context(format!(
                    "The checkout timed out after {waited} and was stopped, so other chats can start. Try again; a very large repository on a slow connection may need a faster link or a smaller checkout."
                )));
            }
            Err(error) => return Err(error),
        };
        if out.success { Ok(()) } else { Err(anyhow!("git {} failed: {}", args.join(" "), out.stderr)) }
    }

    /// Environment-scoped git config for one command: `pairs` appended
    /// after any `GIT_CONFIG_*` entries already in effect (this repo's
    /// extra environment first, then the process environment), so an
    /// existing entry is never clobbered and the appended value wins for
    /// a single-valued key. The user's config files and the command's
    /// arguments stay untouched.
    fn config_env(&self, pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        let lookup = |name: &str| {
            self.env.iter().rev().find(|(key, _)| key == name).map(|(_, value)| value.clone()).or_else(|| std::env::var(name).ok())
        };
        let mut entries: Vec<(String, String)> = Vec::new();
        if let Some(count) = lookup("GIT_CONFIG_COUNT").and_then(|count| count.parse::<usize>().ok()) {
            for index in 0..count {
                if let (Some(key), Some(value)) = (lookup(&format!("GIT_CONFIG_KEY_{index}")), lookup(&format!("GIT_CONFIG_VALUE_{index}")))
                {
                    entries.push((key, value));
                }
            }
        }
        entries.extend(pairs.iter().map(|(key, value)| (key.to_string(), value.to_string())));
        let mut env = vec![("GIT_CONFIG_COUNT".to_string(), entries.len().to_string())];
        for (index, (key, value)) in entries.into_iter().enumerate() {
            env.push((format!("GIT_CONFIG_KEY_{index}"), key));
            env.push((format!("GIT_CONFIG_VALUE_{index}"), value));
        }
        env
    }

    /// A worktree checkout with two narrow one-time retries inside the
    /// same total `limit`. A stalled transfer (see
    /// [`STALL_LOW_SPEED_LIMIT`]) retries once without the low-speed
    /// limit: a dead socket fails in about half a minute and the retry
    /// either finishes on a slow-but-alive remote or surfaces git's
    /// error for creation to show, instead of one attempt sitting on
    /// the socket until the whole checkout timeout. A failure that only
    /// tripped over a sibling worktree being registered (see
    /// [`is_worktree_registration_race`]) retries once after a short
    /// pause, so starting several worktree threads at once does not
    /// fail some of them. `created_branch` names a branch the attempt
    /// itself creates (`worktree add -b`): git removes the folder when
    /// a checkout fails but leaves that branch, so it is deleted before
    /// a retry recreates it. A stall can only happen once checkout is
    /// running, and the registration race only before it starts, so a
    /// pre-existing branch of that name (which fails with its own
    /// error) is never deleted here. Every other failure returns at
    /// once with git's own message.
    async fn checkout_stall_retry(
        &self,
        args: &[&str],
        limit: std::time::Duration,
        created_branch: Option<(&str, &str, &Path)>,
        progress: Option<CheckoutProgressCallback>,
    ) -> Result<()> {
        let started = std::time::Instant::now();
        let limited = self.config_env(&[("http.lowSpeedLimit", STALL_LOW_SPEED_LIMIT), ("http.lowSpeedTime", STALL_LOW_SPEED_TIME)]);
        let limited: Vec<(&str, &str)> = limited.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        let unlimited = self.config_env(&[("http.lowSpeedLimit", "0"), ("http.lowSpeedTime", "0")]);
        let unlimited: Vec<(&str, &str)> = unlimited.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        let mut race_retried = false;
        let mut stall_retried = false;
        loop {
            // The retries share the checkout's total time budget.
            let remaining = limit.saturating_sub(started.elapsed());
            let env = if stall_retried { &unlimited } else { &limited };
            let error = match self.checkout_env(args, remaining, env, progress.clone()).await {
                Ok(()) => return Ok(()),
                Err(error) => error,
            };
            let text = format!("{error:#}");
            if !race_retried && is_worktree_registration_race(&text) {
                race_retried = true;
                // Pause first: the sibling registration has to finish
                // before the branch cleanup below can list worktrees.
                tokio::time::sleep(REGISTRATION_RACE_PAUSE).await;
            } else if !stall_retried && is_stall_abort(&text) {
                stall_retried = true;
            } else {
                return Err(error);
            }
            if let Some((branch, expected, dir)) = created_branch {
                // Git removed the folder when the checkout failed; the
                // branch goes only if it is still the one this attempt
                // created.
                self.delete_created_branch(branch, expected, Some(dir)).await;
            }
            if limit.saturating_sub(started.elapsed()).is_zero() {
                return Err(error);
            }
        }
    }

    /// Changed files with their porcelain codes, untracked files listed one by one.
    pub async fn status_entries(&self) -> Result<Vec<StatusEntry>> {
        let out = self.git(&["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]).await?;
        let mut entries = Vec::new();
        let mut parts = out.split('\0').filter(|part| !part.is_empty());
        while let Some(part) = parts.next() {
            if part.len() < 4 {
                continue;
            }
            let (code, path) = part.split_at(2);
            if code.contains('R') || code.contains('C') {
                // A rename or copy is followed by its original path.
                parts.next();
            }
            entries.push(StatusEntry { code: code.to_string(), path: path.trim_start().to_string() });
        }
        Ok(entries)
    }

    /// The newest `limit` commits of the current branch; empty before the first commit.
    pub async fn log(&self, limit: usize) -> Result<Vec<LogEntry>> {
        if self.head().await.is_none() {
            return Ok(Vec::new());
        }
        let count = limit.max(1).to_string();
        let out = self.git(&["log", "--no-show-signature", "-n", &count, "--format=%H%x1f%an%x1f%aI%x1f%s"]).await?;
        Ok(out
            .lines()
            .filter_map(|line| {
                let mut fields = line.split('\x1f');
                Some(LogEntry {
                    hash: fields.next()?.to_string(),
                    author: fields.next()?.to_string(),
                    date: fields.next()?.to_string(),
                    subject: fields.next().unwrap_or("").to_string(),
                    ..Default::default()
                })
            })
            .collect())
    }

    /// Commits reachable from `to` but not from `from` (`from..to`; an empty
    /// `from` means all of `to`'s history), newest first and at most `limit`, each with the paths it changed (renames
    /// detected). Merge commits list no paths. `from` must be an ancestor of
    /// `to` for the range to mean "what changed since"; check `is_ancestor`
    /// first when history may have been rewritten.
    pub async fn log_range(&self, from: &str, to: &str, limit: usize) -> Result<Vec<LogEntryWithFiles>> {
        const START: &str = "\x1e";
        let count = limit.max(1).to_string();
        let range = if from.is_empty() { to.to_string() } else { format!("{from}..{to}") };
        let out = self
            .git_checked(
                &[
                    "-c",
                    QUOTE_PATH_OFF,
                    "log",
                    "--no-show-signature",
                    "-n",
                    &count,
                    "-M",
                    "--name-status",
                    &format!("--format={START}%H%x1f%an%x1f%aI%x1f%s"),
                    &range,
                ],
                PLUMBING_TIMEOUT,
            )
            .await?
            .stdout;
        let mut entries = Vec::new();
        for block in out.split(START).filter(|block| !block.trim().is_empty()) {
            let (header, files) = block.split_once('\n').unwrap_or((block, ""));
            let mut fields = header.split('\x1f');
            let (Some(hash), Some(author), Some(date)) = (fields.next(), fields.next(), fields.next()) else {
                continue;
            };
            let entry = LogEntry {
                hash: hash.to_string(),
                author: author.to_string(),
                date: date.to_string(),
                subject: fields.next().unwrap_or("").to_string(),
                ..Default::default()
            };
            entries.push(LogEntryWithFiles { entry, files: parse_name_status(files) });
        }
        Ok(entries)
    }

    /// How many commits `from..to` holds (`rev-list --count`).
    pub async fn count_range(&self, from: &str, to: &str) -> Result<usize> {
        let range = if from.is_empty() { to.to_string() } else { format!("{from}..{to}") };
        Ok(self.git_checked(&["rev-list", "--count", &range], PLUMBING_TIMEOUT).await?.stdout.trim().parse().unwrap_or(0))
    }

    /// Paths that differ between two revisions (`diff --name-status -M`).
    pub async fn changed_paths(&self, from: &str, to: &str) -> Result<Vec<PathChange>> {
        Ok(parse_name_status(&self.git(&["-c", QUOTE_PATH_OFF, "diff", "--name-status", "-M", from, to]).await?))
    }

    /// Uncommitted changes to tracked files (or only the staged ones) with a
    /// unified patch cut at `max_bytes`. Untracked files are in `status_entries`.
    pub async fn diff_uncommitted(&self, staged: bool, path: Option<&str>, max_bytes: usize) -> Result<WorkingDiff> {
        let mut base: Vec<&str> = vec!["-c", QUOTE_PATH_OFF, "diff"];
        if staged || self.head().await.is_none() {
            base.push("--cached");
        } else {
            base.push("HEAD");
        }
        let with = |mode: &'static str| {
            let mut args = base.clone();
            args.insert(3, mode);
            args.push("--");
            if let Some(path) = path {
                args.push(path);
            }
            args
        };
        let numstat = self.git(&with("--numstat")).await?;
        let mut patch = legacy_encoding::decode_patch(&self.git_env_bytes(&with("--no-color"), &[]).await?).trim_end().to_string();
        let patch_truncated = truncate_utf8(&mut patch, max_bytes);
        let files = numstat
            .lines()
            .filter_map(|line| {
                let mut parts = line.split('\t');
                let (add, del, path) = (parts.next()?, parts.next()?, parts.next()?);
                Some(WorkingDiffFile {
                    path: path.to_string(),
                    additions: add.parse().unwrap_or(0),
                    deletions: del.parse().unwrap_or(0),
                    binary: add == "-",
                })
            })
            .collect();
        Ok(WorkingDiff { files, patch, patch_truncated })
    }

    /// A configured value, or `None` when it is unset or empty.
    pub async fn config_get(&self, key: &str) -> Option<String> {
        let out = self.output_with(&["config", "--get", key], &[], Some(PLUMBING_TIMEOUT)).await.ok()?;
        Some(out.stdout.trim().to_string()).filter(|value| out.success && !value.is_empty())
    }

    /// The configured commit identity `(name, email)`; either is `None` when unset.
    pub async fn identity(&self) -> (Option<String>, Option<String>) {
        tokio::join!(self.config_get("user.name"), self.config_get("user.email"))
    }

    /// The remote's default branch as the clone recorded it (`origin/HEAD`).
    pub async fn default_branch(&self) -> Option<String> {
        let out = self.git_checked(&["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], PLUMBING_TIMEOUT).await.ok()?.stdout;
        out.strip_prefix("origin/").map(str::to_string).filter(|name| !name.is_empty())
    }

    /// Whether `name` is the branch work must not be committed to directly:
    /// `main`, `master` or the remote's recorded default.
    pub async fn is_default_branch(&self, name: &str) -> bool {
        matches!(name, "main" | "master") || self.default_branch().await.as_deref() == Some(name)
    }

    /// Whether `name` is an acceptable branch name.
    pub async fn is_valid_branch_name(&self, name: &str) -> bool {
        !name.starts_with('-')
            && self.output_with(&["check-ref-format", "--branch", name], &[], Some(PLUMBING_TIMEOUT)).await.is_ok_and(|out| out.success)
    }

    /// Create `name` (forked from `from`, HEAD when `None`) and switch to it.
    /// A checkout like [`Repo::switch`], with the same time bound and the
    /// same refusal to overwrite an ignored local file, which a `from`
    /// commit tracking that path would otherwise replace silently.
    pub async fn create_branch(&self, name: &str, from: Option<&str>) -> Result<()> {
        let mut args = vec!["switch", "--no-overwrite-ignore", "-c", name];
        if let Some(from) = from {
            args.push(from);
        }
        self.checkout(&args, CHECKOUT_TIMEOUT).await
    }

    /// The cleanup override for a commit whose message was written out in
    /// full, or `None` to leave the configured mode in effect. `strip` is
    /// meant for editor commits and would drop every line starting with
    /// `#`, so it gives way to `whitespace`, the mode Git itself defaults
    /// to for a message given with `-m`. Every other value stays.
    pub async fn commit_message_cleanup(&self) -> Option<&'static str> {
        (self.config_get("commit.cleanup").await.as_deref() == Some("strip")).then_some("--cleanup=whitespace")
    }

    /// Stage and commit. With `paths`, only those paths are committed (a new
    /// file is added first); otherwise every tracked and untracked change is.
    /// Uses the configured identity and returns the new commit.
    pub async fn commit(&self, message: &str, paths: Option<&[String]>) -> Result<String> {
        let cleanup = self.commit_message_cleanup().await;
        match paths {
            Some(paths) if !paths.is_empty() => {
                let mut add = vec!["add", "-A", "--"];
                add.extend(paths.iter().map(String::as_str));
                self.git(&add).await?;
                let mut commit = vec!["commit", "-q"];
                commit.extend(cleanup);
                commit.extend(["-m", message, "--"]);
                commit.extend(paths.iter().map(String::as_str));
                self.git(&commit).await?;
            }
            _ => {
                self.git(&["add", "-A", "--", "."]).await?;
                let mut commit = vec!["commit", "-q"];
                commit.extend(cleanup);
                commit.extend(["-m", message]);
                self.git(&commit).await?;
            }
        }
        self.git(&["rev-parse", "HEAD"]).await
    }

    /// The branch's upstream (`origin/feature`), if it has one.
    pub async fn upstream(&self, branch: &str) -> Option<String> {
        self.git_checked(&["rev-parse", "--abbrev-ref", &format!("{branch}@{{upstream}}")], PLUMBING_TIMEOUT)
            .await
            .ok()
            .map(|out| out.stdout)
            .filter(|value| !value.is_empty())
    }

    /// The remote a branch pushes to: its upstream's remote, else `origin`,
    /// else the only remote. `None` when there is no remote.
    pub async fn push_remote(&self, branch: &str) -> Option<String> {
        let remotes: Vec<String> = self.git_checked(&["remote"], PLUMBING_TIMEOUT).await.ok()?.stdout.lines().map(str::to_string).collect();
        if let Some(remote) = self.config_get(&format!("branch.{branch}.remote")).await
            && remotes.contains(&remote)
        {
            return Some(remote);
        }
        match remotes.as_slice() {
            [] => None,
            [only] => Some(only.clone()),
            many => many.iter().find(|remote| remote.as_str() == "origin").cloned(),
        }
    }

    /// Commits of `branch` that its upstream (or, without one, any ref of
    /// `remote`) does not have.
    pub async fn commits_ahead(&self, branch: &str, remote: &str) -> Result<u32> {
        let count = match self.upstream(branch).await {
            Some(upstream) => self.git(&["rev-list", "--count", &format!("{upstream}..{branch}")]).await?,
            None => self.git(&["rev-list", "--count", branch, "--not", &format!("--remotes={remote}")]).await?,
        };
        Ok(count.trim().parse().unwrap_or(0))
    }

    /// Commits `(ahead, behind)` the upstream; `None` without one.
    pub async fn ahead_behind(&self, branch: &str) -> Option<(u32, u32)> {
        let upstream = self.upstream(branch).await?;
        let out = self.git(&["rev-list", "--left-right", "--count", &format!("{upstream}...{branch}")]).await.ok()?;
        let mut parts = out.split_whitespace();
        let behind = parts.next()?.parse().ok()?;
        let ahead = parts.next()?.parse().ok()?;
        Some((ahead, behind))
    }

    /// Merge `branch` into the current branch with a merge commit. A merge that
    /// conflicts is aborted and reports the conflicting paths. Like
    /// [`Repo::switch`], the merge refuses rather than silently replacing
    /// an ignored local file at a path the merged branch tracks.
    pub async fn merge_no_ff(&self, branch: &str, message: &str) -> Result<MergeOutcome> {
        let cleanup = self.commit_message_cleanup().await;
        let mut merge = vec!["merge", "--no-overwrite-ignore", "--no-ff", "--no-edit"];
        merge.extend(cleanup);
        merge.extend(["-m", message, branch]);
        let out = self.output(&merge).await?;
        if out.success {
            if out.stdout.contains("Already up to date") {
                return Ok(MergeOutcome::AlreadyUpToDate);
            }
            return Ok(MergeOutcome::Merged { commit: self.git(&["rev-parse", "HEAD"]).await? });
        }
        let unmerged = self.output(&["-c", QUOTE_PATH_OFF, "diff", "--name-only", "--diff-filter=U"]).await?;
        let paths: Vec<String> = unmerged.stdout.lines().map(str::to_string).filter(|path| !path.is_empty()).collect();
        if self.rev_parse("MERGE_HEAD").await.is_ok() {
            self.output(&["merge", "--abort"]).await?;
        }
        if paths.is_empty() {
            let detail = if out.stderr.is_empty() { out.stdout } else { out.stderr };
            return Err(anyhow!("git merge failed: {detail}"));
        }
        Ok(MergeOutcome::Conflict { paths })
    }

    /// Commits in `from..to`, newest first, capped at `limit`, with the
    /// total count. Both ends are commit ids the caller resolved.
    pub async fn range_commits(&self, from: &str, to: &str, limit: usize) -> Result<(Vec<(String, String)>, u32)> {
        let range = format!("{from}..{to}");
        let count: u32 = self.git(&["rev-list", "--count", &range]).await?.trim().parse().unwrap_or(0);
        if count == 0 {
            return Ok((Vec::new(), 0));
        }
        let max = format!("--max-count={limit}");
        let out = self.git(&["log", "--no-show-signature", &max, "--format=%H%x09%s", &range]).await?;
        let commits =
            out.lines().filter_map(|line| line.split_once('\t').map(|(id, subject)| (id.to_string(), subject.to_string()))).collect();
        Ok((commits, count))
    }

    /// Branches checked out in a worktree of this repository, with the
    /// worktree folder for each (`worktree list --porcelain`).
    pub async fn checked_out_branches(&self) -> Result<Vec<(PathBuf, String)>> {
        let out = self.git_checked(&["worktree", "list", "--porcelain"], PLUMBING_TIMEOUT).await?;
        let mut result = Vec::new();
        let mut folder: Option<PathBuf> = None;
        for line in out.stdout.lines() {
            if let Some(path) = line.strip_prefix("worktree ") {
                folder = Some(PathBuf::from(path));
            } else if let Some(branch) = line.strip_prefix("branch refs/heads/")
                && let Some(folder) = folder.clone()
            {
                result.push((folder, branch.to_string()));
            }
        }
        Ok(result)
    }

    /// Fast-forward local branch `target` from `expected` to `source_head`.
    /// Never creates a merge commit. A target checked out in
    /// `allowed_checkout` moves through a fast-forward merge there, so its
    /// files and index move together; a target checked out anywhere else
    /// refuses. Otherwise the ref moves with an expected-old-value update,
    /// so a target that moved since the preview fails instead of being
    /// overwritten. Callers check dirty state first.
    pub async fn fast_forward_branch(
        &self,
        target: &str,
        expected: &str,
        source_head: &str,
        allowed_checkout: Option<&Path>,
    ) -> Result<String> {
        let reference = format!("refs/heads/{target}");
        if self.rev_parse(&reference).await? != expected {
            return Err(anyhow!("{target} moved since the preview. Refresh and try again."));
        }
        if !self.is_ancestor(expected, source_head).await? {
            return Err(anyhow!("{target} has moved. A fast-forward is no longer possible."));
        }
        if let Some((folder, _)) = self.checked_out_branches().await?.into_iter().find(|(_, branch)| branch == target) {
            let allowed = allowed_checkout
                .and_then(|path| std::fs::canonicalize(path).ok())
                .is_some_and(|path| std::fs::canonicalize(&folder).is_ok_and(|folder| path == folder || path.starts_with(&folder)));
            if !allowed {
                return Err(anyhow!("{target} is checked out in another worktree. Merge there or choose another branch."));
            }
            let checkout = Repo::new(&folder);
            if checkout.current_branch().await.as_deref() != Some(target) || checkout.rev_parse("HEAD").await? != expected {
                return Err(anyhow!("{target} moved since the preview. Refresh and try again."));
            }
            // Refuse rather than replace an ignored local file, as in
            // `Repo::switch`: a fast-forward can track a path the checkout
            // currently holds only as an ignored file.
            let out = checkout.output(&["merge", "--no-overwrite-ignore", "--ff-only", "--no-edit", source_head]).await?;
            if !out.success {
                let detail = if out.stderr.is_empty() { out.stdout } else { out.stderr };
                return Err(anyhow!("git merge --ff-only failed: {detail}"));
            }
            let head = checkout.rev_parse("HEAD").await?;
            if head != source_head {
                return Err(anyhow!("{target} did not fast-forward to the previewed head. Inspect it with Git."));
            }
            return Ok(head);
        }
        self.git_checked(&["update-ref", &reference, source_head, expected], PLUMBING_TIMEOUT).await?;
        Ok(source_head.to_string())
    }

    /// `git push -u remote branch`. Never forced; a rejected push is an error.
    pub async fn push_upstream(&self, remote: &str, branch: &str) -> Result<String> {
        let out = self.output_with(&["push", "-u", remote, branch], &[], Some(std::time::Duration::from_secs(120))).await?;
        if !out.success {
            return Err(anyhow!("git push failed: {}", out.stderr));
        }
        Ok(if out.stderr.is_empty() { out.stdout } else { out.stderr })
    }

    // ---- worktrees ----

    /// Add a worktree on a new branch, forked from `start` (HEAD when `None`).
    /// This is the background checkout thread creation waits on (full or
    /// sparse, fetching missing files in a partial clone): bounded by
    /// [`CHECKOUT_TIMEOUT`], with the whole process tree stopped past it,
    /// so one hung checkout fails visibly and frees creation for the chats
    /// queued behind it instead of holding them forever. A transfer that
    /// stalls on a dead socket gives up far sooner and retries once
    /// without the low-speed limit, and a start that only tripped over
    /// a sibling worktree being registered retries once after a short
    /// pause (see [`Repo::checkout_stall_retry`]).
    pub async fn worktree_add(&self, path: &Path, branch: &str, start: Option<&str>) -> Result<()> {
        self.worktree_add_within(path, branch, start, CHECKOUT_TIMEOUT).await
    }

    /// [`Repo::worktree_add`], forwarding git's own checkout and fetch
    /// progress to `progress` as it is reported.
    pub async fn worktree_add_with_progress(
        &self,
        path: &Path,
        branch: &str,
        start: Option<&str>,
        progress: CheckoutProgressCallback,
    ) -> Result<()> {
        self.worktree_add_within_progress(path, branch, start, CHECKOUT_TIMEOUT, Some(progress)).await
    }

    async fn worktree_add_within(&self, path: &Path, branch: &str, start: Option<&str>, limit: std::time::Duration) -> Result<()> {
        self.worktree_add_within_progress(path, branch, start, limit, None).await
    }

    async fn worktree_add_within_progress(
        &self,
        path: &Path,
        branch: &str,
        start: Option<&str>,
        limit: std::time::Duration,
        progress: Option<CheckoutProgressCallback>,
    ) -> Result<()> {
        let p = path.to_string_lossy().to_string();
        // The source commit the new branch will point at, so a stall retry
        // can tell its own branch from one somebody else moved. Unresolvable
        // here means the add fails plainly and no branch is touched, unless
        // git confirms HEAD is unborn: a fresh repository with no commit
        // yet has no paths to check out, so the worktree starts orphaned
        // on the new branch instead of bouncing the first message. The
        // ordinary form cannot say that: `--no-track` conflicts with the
        // orphan git would infer. A HEAD ref that exists but does not
        // resolve to a commit is corruption, not an empty repository, and
        // keeps the ordinary form and its real git error.
        let source = self.rev_parse(start.unwrap_or("HEAD")).await.ok();
        let orphan = start.is_none() && source.is_none() && self.head_is_unborn().await;
        let args = if orphan {
            vec!["worktree", "add", "--orphan", "-b", branch, &p]
        } else {
            // A remote-tracking start must not become the new branch's tracked branch.
            let mut args = vec!["worktree", "add", "--no-track", "-b", branch, &p];
            if let Some(start) = start {
                args.push(start);
            }
            args
        };
        let created = source.as_deref().map(|expected| (branch, expected, path));
        let target = self.workdir.join(path);
        let new_path = matches!(target.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
        let result = self.checkout_stall_retry(&args, limit, created, progress).await;
        if new_path && result.as_ref().is_err_and(|e| e.is::<GitTimedOut>()) {
            self.unlock_interrupted_add(&target, branch).await;
        }
        result
    }

    // A killed git can leave its temporary "initializing" lock behind.
    // Ordinary cleanup cannot remove or prune that registration. Only release
    // the exact new checkout's initialization lock, never force-remove a tree.
    async fn unlock_interrupted_add(&self, path: &Path, branch: &str) {
        let Ok(target) = path.canonicalize() else { return };
        let Ok(list) = self.git_checked(&["worktree", "list", "--porcelain", "-z"], PROBE_TIMEOUT).await else { return };
        let expected = format!("branch refs/heads/{branch}");
        for entry in list.stdout.split("\0\0") {
            let mut fields = entry.split('\0');
            let Some(dir) = fields.next().and_then(|line| line.strip_prefix("worktree ")) else { continue };
            if fields.clone().any(|line| line == expected)
                && fields.any(|line| line == "locked initializing")
                && Path::new(dir).canonicalize().is_ok_and(|p| p == target)
            {
                let _ = self.git_checked(&["worktree", "unlock", dir], PROBE_TIMEOUT).await;
                break;
            }
        }
    }

    /// Whether HEAD names a branch that does not exist yet, as in a fresh
    /// `git init`: git confirms the symbolic target, and the target ref
    /// itself does not resolve. A ref that resolves to a missing or
    /// non-commit object answers `false`, so corruption is never treated
    /// as an empty repository.
    async fn head_is_unborn(&self) -> bool {
        let Ok(head_ref) = self.git_checked(&["symbolic-ref", "-q", "HEAD"], PLUMBING_TIMEOUT).await else {
            return false;
        };
        let head_ref = head_ref.stdout.trim();
        !head_ref.is_empty() && self.git_checked(&["rev-parse", "--verify", "-q", head_ref], PLUMBING_TIMEOUT).await.is_err()
    }

    /// Restore a managed worktree on its retained branch. A checkout like
    /// [`Repo::worktree_add`], with the same time bound and stall retry;
    /// the branch already exists, so the retry needs no cleanup.
    pub async fn worktree_add_existing(&self, path: &Path, branch: &str) -> Result<()> {
        self.checkout_stall_retry(&["worktree", "add", &path.to_string_lossy(), branch], CHECKOUT_TIMEOUT, None, None).await
    }

    /// [`Repo::worktree_add_existing`], forwarding git's progress.
    pub async fn worktree_add_existing_with_progress(&self, path: &Path, branch: &str, progress: CheckoutProgressCallback) -> Result<()> {
        self.checkout_stall_retry(&["worktree", "add", &path.to_string_lossy(), branch], CHECKOUT_TIMEOUT, None, Some(progress)).await
    }

    /// Forget the registration of the one worktree at `path` when its
    /// folder is gone, so its branch can be reused or judged. Other
    /// missing registrations stay: a worktree on an unplugged drive
    /// looks deleted, and clearing an unrelated one must not forget it,
    /// which is why this is not `git worktree prune`. The folder itself
    /// is never deleted, not even an empty one, and a folder whose
    /// `.git` is still there keeps its registration, as does a locked
    /// one. No registration for `path` is already the wanted state.
    /// Bounded: it runs in checkout cleanup (see [`Repo::delete_branch`]).
    pub async fn worktree_forget_missing(&self, path: &Path) -> Result<()> {
        let target = if path.is_absolute() { path.to_path_buf() } else { self.workdir.join(path) };
        if target.join(".git").exists() {
            return Ok(());
        }
        let common = self.git_checked(&["rev-parse", "--git-common-dir"], PLUMBING_TIMEOUT).await?.stdout;
        let common = PathBuf::from(common.trim());
        let common = if common.is_absolute() { common } else { self.workdir.join(common) };
        let mut entries = match tokio::fs::read_dir(common.join("worktrees")).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error).context("read worktree registrations"),
        };
        let wanted = path_spellings(&target);
        while let Some(entry) = entries.next_entry().await.context("read worktree registrations")? {
            let registration = entry.path();
            if registration.join("locked").exists() {
                continue;
            }
            let Ok(gitdir) = tokio::fs::read_to_string(registration.join("gitdir")).await else { continue };
            let gitdir = gitdir.trim();
            let Some(owner) = gitdir.strip_suffix("/.git").or_else(|| gitdir.strip_suffix("\\.git")) else { continue };
            if !path_spellings(Path::new(owner)).iter().any(|spelling| wanted.contains(spelling)) {
                continue;
            }
            // The folder may have come back while we looked. Its files
            // are never deleted here, and an intact checkout keeps its
            // registration.
            if target.join(".git").exists() {
                return Ok(());
            }
            tokio::fs::remove_dir_all(&registration)
                .await
                .with_context(|| format!("forget the missing worktree at {}", target.display()))?;
            return Ok(());
        }
        Ok(())
    }

    /// Remove a worktree. Bounded by [`CHECKOUT_TIMEOUT`]: deleting a very
    /// large tree can legitimately take minutes, but a hung removal in
    /// checkout cleanup must not keep holding creation either.
    pub async fn worktree_remove(&self, path: &Path, force: bool) -> Result<()> {
        let p = path.to_string_lossy().to_string();
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&p);
        self.git_checked(&args, CHECKOUT_TIMEOUT).await.map(|_| ())
    }
}

/// The kept snapshot index of the repository folder `prefix` (empty at the
/// top level). Each folder keeps its own: they cover different paths.
fn snapshot_index_name(prefix: &str) -> String {
    if prefix.is_empty() {
        return SNAPSHOT_INDEX.to_string();
    }
    // FNV-1a: stable across builds, unlike the standard hasher.
    let hash = prefix.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
    format!("{SNAPSHOT_INDEX}-{hash:016x}")
}

fn restore_file_times(path: &Path, metadata: &std::fs::Metadata) -> Result<()> {
    let modified = metadata.modified().context("read git index modified time")?;
    let accessed = metadata.accessed().unwrap_or(modified);
    let times = std::fs::FileTimes::new().set_accessed(accessed).set_modified(modified);
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .with_context(|| format!("open temporary git index {}", path.display()))?
        .set_times(times)
        .with_context(|| format!("restore temporary git index times {}", path.display()))
}

/// Bytes in a file or directory tree (symlinks not followed), counted until
/// `limit` is reached.
fn size_up_to(path: &Path, limit: u64) -> u64 {
    let Ok(metadata) = std::fs::symlink_metadata(path) else { return 0 };
    if !metadata.is_dir() {
        return metadata.len();
    }
    let mut total = 0;
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else { continue };
            if metadata.is_dir() {
                pending.push(entry.path());
            } else {
                total += metadata.len();
                if total >= limit {
                    return total;
                }
            }
        }
    }
    total
}

fn truncate_utf8(value: &mut String, max_bytes: usize) -> bool {
    if value.len() <= max_bytes {
        return false;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value.truncate(end);
    true
}

/// Parse `--name-status` lines (`M\tpath`, `R100\told\tnew`). Blank lines
/// and lines without a path are skipped.
fn parse_name_status(text: &str) -> Vec<PathChange> {
    let mut changes = Vec::new();
    for line in text.lines() {
        let mut parts = line.split('\t');
        let code = parts.next().unwrap_or("");
        let a = parts.next().unwrap_or("").to_string();
        let b = parts.next().map(str::to_string);
        if code.is_empty() || a.is_empty() {
            continue;
        }
        let (status, path, old_path) = match code.chars().next() {
            Some('A') => (FileStatus::Added, a, None),
            Some('M') => (FileStatus::Modified, a, None),
            Some('D') => (FileStatus::Deleted, a, None),
            Some('R') => (FileStatus::Renamed, b.clone().unwrap_or_default(), Some(a)),
            Some('C') => (FileStatus::Copied, b.clone().unwrap_or_default(), Some(a)),
            Some('T') => (FileStatus::TypeChanged, a, None),
            _ => (FileStatus::Unknown, a, None),
        };
        changes.push(PathChange { status, path, old_path });
    }
    changes
}

/// `:(exclude,literal)<path>` pathspecs for paths relative to the workdir.
pub fn exclude_pathspecs(paths: &[String]) -> Vec<String> {
    paths.iter().map(|path| format!(":(exclude,literal){}", path.trim_end_matches('/'))).collect()
}

pub fn checkpoint_ref(thread_id: &str, turn_id: &str, which: &str) -> String {
    format!("refs/koko/{thread_id}/{turn_id}/{which}")
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_repo() -> (tempfile::TempDir, Repo) {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repo::new(dir.path());
        repo.git(&["init", "-q"]).await.unwrap();
        repo.git(&["config", "core.autocrlf", "false"]).await.unwrap();
        repo.git(&["config", "user.email", "t@t"]).await.unwrap();
        repo.git(&["config", "user.name", "t"]).await.unwrap();
        (dir, repo)
    }

    /// A finished git with this exit code and stderr.
    fn exited(code: i32, stderr: &str) -> std::io::Result<std::process::Output> {
        #[cfg(unix)]
        let status = std::os::unix::process::ExitStatusExt::from_raw(code << 8);
        #[cfg(windows)]
        let status = std::os::windows::process::ExitStatusExt::from_raw(code as u32);
        Ok(std::process::Output { status, stdout: Vec::new(), stderr: stderr.as_bytes().to_vec() })
    }

    #[test]
    fn only_gits_own_answer_reads_as_not_a_repository() {
        let here = Path::new("/work/plain");
        let not_repo = "fatal: not a git repository (or any of the parent directories): .git\n";
        assert_eq!(probe_state(exited(128, not_repo), here), RepoState::NotRepo);
        // Any other failure carries git's reason, even one whose path holds the same words.
        let misleading = "fatal: cannot change to '/work/not a git repository/x': Permission denied\n";
        assert_eq!(
            probe_state(exited(128, misleading), Path::new("/work/not a git repository/x")),
            RepoState::Failed("fatal: cannot change to '/work/not a git repository/x': Permission denied".into())
        );
        assert_eq!(probe_state(exited(128, &format!("warning: x\n{not_repo}")), here), RepoState::NotRepo);
        // The right words with another exit code are not git's answer either.
        assert!(matches!(probe_state(exited(1, not_repo), here), RepoState::Failed(_)));
        assert_eq!(probe_state(exited(1, ""), here), RepoState::Failed("git exited with status 1".into()));
        // The ownership refusal keeps its remedy.
        let unsafe_dir = "fatal: detected dubious ownership in repository at '/work/plain'\n";
        assert!(matches!(probe_state(exited(128, unsafe_dir), here), RepoState::Unsafe(message) if message.contains("safe.directory")));
    }

    /// An executable file named `git` in `dir`, standing in for a real one.
    fn fake_git(dir: &Path) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let git = dir.join("git");
        std::fs::write(&git, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git
    }

    /// A developer directory that really holds `usr/bin/git`.
    fn fake_developer_dir(root: &Path) -> PathBuf {
        fake_git(&root.join("usr/bin"));
        root.to_path_buf()
    }

    #[test]
    fn macos_git_prefers_a_standalone_git_and_never_the_stub() {
        let root = tempfile::tempdir().unwrap();
        let standalone = fake_git(&root.path().join("bin"));
        let later = fake_git(&root.path().join("later"));
        let path = std::env::join_paths([Path::new("/usr/bin"), standalone.parent().unwrap(), later.parent().unwrap()]).unwrap();
        // The system shim comes first on PATH and still loses; the first
        // standalone git wins, and no developer directory is needed.
        assert_eq!(resolve_macos_git(Some(&path), None, None), Some(standalone.canonicalize().unwrap()));
        // Only the stub on PATH, no developer tools: spawn nothing.
        let stub_only = std::env::join_paths([Path::new("/usr/bin")]).unwrap();
        assert_eq!(resolve_macos_git(Some(&stub_only), None, None), None);
        assert_eq!(resolve_macos_git(None, None, None), None);
        assert_eq!(resolve_macos_git(Some(std::ffi::OsStr::new("")), None, None), None);
    }

    #[test]
    fn macos_system_git_needs_a_developer_directory_that_holds_git() {
        let root = tempfile::tempdir().unwrap();
        let tools = fake_developer_dir(&root.path().join("CommandLineTools"));
        let empty = root.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let gone = root.path().join("gone");
        let stub_only = std::env::join_paths([Path::new("/usr/bin")]).unwrap();
        // Tools installed: the system git runs.
        assert_eq!(resolve_macos_git(Some(&stub_only), None, Some(&tools)), Some(PathBuf::from(SYSTEM_GIT)));
        // A selection that points nowhere, or at a folder without git, is
        // tools absent, not a working git.
        assert_eq!(resolve_macos_git(Some(&stub_only), None, Some(&gone)), None);
        assert_eq!(resolve_macos_git(Some(&stub_only), None, Some(&empty)), None);
        // The DEVELOPER_DIR override settles it both ways.
        assert_eq!(resolve_macos_git(Some(&stub_only), Some(&tools), Some(&gone)), Some(PathBuf::from(SYSTEM_GIT)));
        assert_eq!(resolve_macos_git(Some(&stub_only), Some(&gone), Some(&tools)), None);
    }

    #[cfg(unix)]
    #[test]
    fn macos_git_skips_links_to_the_stub_and_files_that_cannot_run() {
        let root = tempfile::tempdir().unwrap();
        let shim_dir = root.path().join("shim");
        std::fs::create_dir_all(&shim_dir).unwrap();
        std::os::unix::fs::symlink(SYSTEM_GIT, shim_dir.join("git")).unwrap();
        let plain_dir = root.path().join("plain");
        std::fs::create_dir_all(&plain_dir).unwrap();
        std::fs::write(plain_dir.join("git"), "").unwrap();
        let standalone = fake_git(&root.path().join("bin"));
        let path = std::env::join_paths([&shim_dir, &plain_dir, standalone.parent().unwrap()]).unwrap();
        assert_eq!(resolve_macos_git(Some(&path), None, None), Some(standalone.canonicalize().unwrap()));
        // With nothing after them, neither counts as a git.
        let path = std::env::join_paths([&shim_dir, &plain_dir]).unwrap();
        assert_eq!(resolve_macos_git(Some(&path), None, None), None);
    }

    #[tokio::test]
    async fn a_plain_folder_a_missing_folder_and_a_repository_are_told_apart() {
        let plain = tempfile::tempdir().unwrap();
        // Whatever language the test machine's git speaks, the probe reads it untranslated.
        assert_eq!(Repo::probe(plain.path()).await, RepoState::NotRepo);
        assert!(!Repo::check(plain.path()).await.unwrap());
        let gone = plain.path().join("gone");
        assert_eq!(Repo::probe(&gone).await, RepoState::Missing);
        assert!(!Repo::is_repo(&gone).await);
        let (repo_dir, _repo) = init_repo().await;
        assert_eq!(Repo::probe(repo_dir.path()).await, RepoState::Repo);
    }

    #[test]
    fn a_git_that_cannot_start_is_not_a_missing_repository() {
        let missing = probe_state(Err(std::io::Error::new(std::io::ErrorKind::NotFound, "program not found")), Path::new("."));
        assert_eq!(missing, RepoState::GitUnavailable(std::io::ErrorKind::NotFound));
        let denied = probe_state(Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)), Path::new("."));
        assert_eq!(denied, RepoState::GitUnavailable(std::io::ErrorKind::PermissionDenied));
        // The typed error names git and keeps the cause, as the daemon's `tool_missing` problem reads it.
        let error = Repo::git_unavailable(std::io::ErrorKind::NotFound);
        assert_eq!((error.tool().as_str(), error.kind()), ("git", std::io::ErrorKind::NotFound));
        assert_eq!(error.to_string(), "run git: program not found");
    }

    #[tokio::test]
    async fn inherited_repository_location_variables_do_not_redirect_git() {
        let (dir_a, repo_a) = init_repo().await;
        let (dir_b, repo_b) = init_repo().await;
        repo_a.git(&["symbolic-ref", "HEAD", "refs/heads/alpha"]).await.unwrap();
        repo_b.git(&["symbolic-ref", "HEAD", "refs/heads/beta"]).await.unwrap();
        // Simulate a daemon environment inherited from a hook or wrapper
        // pointing at repository B, then clear it as every spawn does.
        let mut cmd = Command::new("git").no_window();
        cmd.arg("-C").arg(dir_a.path()).args(["symbolic-ref", "--short", "HEAD"]);
        cmd.env("GIT_DIR", dir_b.path().join(".git")).env("GIT_WORK_TREE", dir_b.path());
        cmd.env("GIT_INDEX_FILE", dir_b.path().join(".git/index"));
        scrub_git_env(&mut cmd);
        let out = cmd.output().await.unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "alpha");
        // A variable set deliberately after the scrub still wins, as the
        // snapshot index does.
        let index = dir_a.path().join("snapshot-index");
        let mut cmd = Command::new("git").no_window();
        cmd.arg("-C").arg(dir_a.path()).args(["rev-parse", "--git-path", "index"]);
        cmd.env("GIT_DIR", dir_b.path().join(".git"));
        scrub_git_env(&mut cmd);
        cmd.env("GIT_INDEX_FILE", &index);
        let out = cmd.output().await.unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), index.to_string_lossy());
    }

    #[tokio::test]
    async fn a_repository_checks_out_without_an_error() {
        let (repo_dir, _repo) = init_repo().await;
        assert!(Repo::check(repo_dir.path()).await.unwrap());
    }

    #[tokio::test]
    async fn ref_tips_reads_every_branch_the_current_one_and_origin_head_in_one_call() {
        let (dir, repo) = init_repo().await;
        repo.git(&["symbolic-ref", "HEAD", "refs/heads/trunk"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let first = repo.head().await.unwrap();
        repo.git(&["branch", "koko/child"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        repo.git(&["commit", "-qam", "second"]).await.unwrap();
        let second = repo.head().await.unwrap();
        let timeout = std::time::Duration::from_secs(5);

        let tips = repo.ref_tips(timeout).await.unwrap();
        assert_eq!(tips.branches.get("trunk"), Some(&second));
        assert_eq!(tips.branches.get("koko/child"), Some(&first));
        assert_eq!((tips.current.as_deref(), tips.origin_default.as_deref()), (Some("trunk"), None));

        repo.git(&["update-ref", "refs/remotes/origin/trunk", &second]).await.unwrap();
        repo.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]).await.unwrap();
        repo.git(&["checkout", "-q", "--detach"]).await.unwrap();
        let tips = repo.ref_tips(timeout).await.unwrap();
        assert_eq!((tips.current.as_deref(), tips.origin_default.as_deref()), (None, Some("trunk")));
        assert_eq!(tips.branches.len(), 2, "remote refs are not branches: {:?}", tips.branches);
        assert_eq!(repo.merge_base("trunk", "koko/child").await.unwrap(), first);

        // Status that leaves the index alone still sees the change, and a hung git gives up.
        std::fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        assert_eq!(repo.status_porcelain_unlocked(&[], timeout).await.unwrap(), [" M a.txt"]);
        // A file-system monitor hook that sleeps holds `git status`; a timeout of a
        // few nanoseconds instead raced a fast git on a busy runner.
        let hook = if cfg!(windows) { "powershell.exe -NoProfile -Command \"Start-Sleep -Seconds 10\"" } else { "sleep 10; :" };
        repo.git(&["config", "core.fsmonitor", hook]).await.unwrap();
        let error = repo.status_porcelain_unlocked(&[], std::time::Duration::from_millis(300)).await.unwrap_err();
        assert!(error.to_string().contains("timed out"), "{error}");
    }

    #[tokio::test]
    async fn snapshot_diff_restore_roundtrip() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let before = repo.snapshot("before").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.path().join("new.txt"), "hi\n").unwrap();
        let after = repo.snapshot("after").await.unwrap();

        let d = repo.diff(&before, &after).await.unwrap();
        assert_eq!(d.files.len(), 2);
        let a = d.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!(a.status, FileStatus::Modified);
        assert_eq!(a.additions, 1);
        let n = d.files.iter().find(|f| f.path == "new.txt").unwrap();
        assert_eq!(n.status, FileStatus::Added);
        assert!(d.patch.contains("+two"));

        // The user's real index is untouched by snapshots.
        let status = repo.git(&["status", "--porcelain"]).await.unwrap();
        assert!(status.contains("?? new.txt"), "{status}");

        repo.restore(&before).await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "one\n");
        assert!(!dir.path().join("new.txt").exists());
    }

    /// An ignored file force-added during the turn is absent from the
    /// checkpoint, so a plain restore used to delete it from disk with
    /// the rest of the index. It must stay, contents unchanged and no
    /// longer staged, whether it predates the turn or was created during
    /// it, while tracked changes revert and new untracked files go.
    #[tokio::test]
    async fn restore_keeps_ignored_files_force_added_during_the_turn() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        std::fs::write(root.join(".gitignore"), ".env\n*.local\n").unwrap();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        std::fs::write(root.join("kept.local"), "committed\n").unwrap();
        repo.git(&["add", ".gitignore", "a.txt"]).await.unwrap();
        repo.git(&["add", "-f", "kept.local"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        std::fs::write(root.join(".env"), "secret\n").unwrap();
        std::fs::create_dir(root.join("sub dir")).unwrap();
        std::fs::write(root.join("sub dir/caf\u{e9}.local"), "nested\n").unwrap();

        let before = repo.snapshot("before").await.unwrap();
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(root.join("kept.local"), "changed\n").unwrap();
        std::fs::write(root.join("notes.txt"), "new\n").unwrap();
        std::fs::write(root.join("new.local"), "created\n").unwrap();
        repo.git(&["add", "-f", ".env", "new.local", "sub dir/caf\u{e9}.local"]).await.unwrap();

        repo.restore(&before).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(".env")).unwrap(), "secret\n", "pre-existing ignored file survives");
        assert_eq!(std::fs::read_to_string(root.join("new.local")).unwrap(), "created\n", "ignored file created during the turn survives");
        assert_eq!(std::fs::read_to_string(root.join("sub dir/caf\u{e9}.local")).unwrap(), "nested\n");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "one\n", "tracked changes still revert");
        assert_eq!(
            std::fs::read_to_string(root.join("kept.local")).unwrap(),
            "committed\n",
            "an ignored file in the checkpoint still reverts"
        );
        assert!(!root.join("notes.txt").exists(), "non-ignored untracked files are still removed");
        let staged = repo.git(&["ls-files", "-c", "-i", "--exclude-standard"]).await.unwrap();
        assert_eq!(staged, "kept.local", "kept files are no longer staged: {staged}");
    }

    /// The pathspec restore form deletes the same way, so it keeps
    /// force-added ignored files too, and leaves the excluded part of
    /// the tree, staged ignored files included, exactly as it was.
    #[tokio::test]
    async fn restore_excluding_keeps_ignored_files_force_added_during_the_turn() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        std::fs::write(root.join(".gitignore"), ".env\n*.local\n").unwrap();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        repo.git(&["add", ".gitignore", "a.txt"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        std::fs::write(root.join(".env"), "secret\n").unwrap();
        std::fs::create_dir(root.join("api")).unwrap();
        std::fs::write(root.join("api/x.local"), "member\n").unwrap();
        let exclude = vec!["api".to_string()];

        let before = repo.snapshot_excluding("before", &exclude).await.unwrap();
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(root.join("notes.txt"), "new\n").unwrap();
        repo.git(&["add", "-f", ".env", "api/x.local"]).await.unwrap();

        repo.restore_excluding(&before, &exclude).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(".env")).unwrap(), "secret\n", "force-added ignored file survives");
        assert_eq!(std::fs::read_to_string(root.join("api/x.local")).unwrap(), "member\n", "excluded tree is left alone");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "one\n", "tracked changes still revert");
        assert!(!root.join("notes.txt").exists(), "non-ignored untracked files are still removed");
        let staged = repo.git(&["ls-files", "-c", "-i", "--exclude-standard"]).await.unwrap();
        assert_eq!(staged, "api/x.local", "only the excluded file stays staged: {staged}");
    }

    /// A directory link to a folder outside the project: a symlink, or
    /// on Windows a junction, which needs no privilege and is the shape
    /// git mistakes for an ordinary directory.
    fn make_dir_link(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        junction::create(target, link).unwrap();
    }

    /// A turn that swaps a tracked folder for a link to a folder outside
    /// the project must not let the rewind write or delete through it:
    /// the outside files keep their contents, the link itself goes, and
    /// the tracked folder comes back as a real folder. A link inside an
    /// ignored folder is not the restore's business and stays.
    #[tokio::test]
    async fn restore_never_writes_through_a_directory_link() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("file.txt"), "outside\n").unwrap();
        std::fs::write(outside.path().join("keep.txt"), "keep\n").unwrap();
        std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        std::fs::create_dir(root.join("tracked")).unwrap();
        std::fs::write(root.join("tracked/file.txt"), "snapshot\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let before = repo.snapshot("before").await.unwrap();

        std::fs::remove_dir_all(root.join("tracked")).unwrap();
        make_dir_link(outside.path(), &root.join("tracked"));
        make_dir_link(outside.path(), &root.join("untracked-link"));
        std::fs::create_dir(root.join("ignored")).unwrap();
        make_dir_link(outside.path(), &root.join("ignored/link"));

        repo.restore(&before).await.unwrap();
        assert_eq!(std::fs::read_to_string(outside.path().join("file.txt")).unwrap(), "outside\n", "no write through the link");
        assert_eq!(std::fs::read_to_string(outside.path().join("keep.txt")).unwrap(), "keep\n", "no delete through the link");
        assert!(!std::fs::symlink_metadata(root.join("tracked")).unwrap().file_type().is_symlink(), "tracked folder is real again");
        assert_eq!(std::fs::read_to_string(root.join("tracked/file.txt")).unwrap(), "snapshot\n");
        assert!(std::fs::symlink_metadata(root.join("untracked-link")).is_err(), "untracked link itself is removed");
        assert!(
            std::fs::symlink_metadata(root.join("ignored/link")).unwrap().file_type().is_symlink(),
            "link inside an ignored folder stays"
        );
    }

    /// The pathspec restore form guards the same way, and a link in the
    /// excluded tree is left exactly as it was.
    #[tokio::test]
    async fn restore_excluding_never_writes_through_a_directory_link() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("file.txt"), "outside\n").unwrap();
        std::fs::write(outside.path().join("keep.txt"), "keep\n").unwrap();
        std::fs::create_dir(root.join("tracked")).unwrap();
        std::fs::write(root.join("tracked/file.txt"), "snapshot\n").unwrap();
        std::fs::create_dir(root.join("member")).unwrap();
        std::fs::write(root.join("member/a.txt"), "member\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let exclude = vec!["member".to_string()];
        let before = repo.snapshot_excluding("before", &exclude).await.unwrap();

        std::fs::remove_dir_all(root.join("tracked")).unwrap();
        make_dir_link(outside.path(), &root.join("tracked"));
        make_dir_link(outside.path(), &root.join("member/link"));

        repo.restore_excluding(&before, &exclude).await.unwrap();
        assert_eq!(std::fs::read_to_string(outside.path().join("file.txt")).unwrap(), "outside\n", "no write through the link");
        assert_eq!(std::fs::read_to_string(outside.path().join("keep.txt")).unwrap(), "keep\n", "no delete through the link");
        assert!(!std::fs::symlink_metadata(root.join("tracked")).unwrap().file_type().is_symlink(), "tracked folder is real again");
        assert_eq!(std::fs::read_to_string(root.join("tracked/file.txt")).unwrap(), "snapshot\n");
        assert!(std::fs::symlink_metadata(root.join("member/link")).unwrap().file_type().is_symlink(), "link in the excluded tree stays");
    }

    /// A turn that swaps a tracked folder for a plain file must still
    /// rewind: the link walk stops at the file instead of failing on
    /// the path below it, and git recreates the folder and its content.
    #[tokio::test]
    async fn restore_replaces_a_plain_file_that_took_a_folder() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        std::fs::create_dir(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/a.md"), "snapshot\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let before = repo.snapshot("before").await.unwrap();

        std::fs::remove_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs"), "plain file\n").unwrap();

        repo.restore(&before).await.unwrap();
        assert!(root.join("docs").is_dir(), "snapshot folder is back");
        assert_eq!(std::fs::read_to_string(root.join("docs/a.md")).unwrap(), "snapshot\n");
    }

    /// The pathspec restore form shares the link walk, so it rewinds
    /// the same swap and leaves the excluded tree alone.
    #[tokio::test]
    async fn restore_excluding_replaces_a_plain_file_that_took_a_folder() {
        let (dir, repo) = init_repo().await;
        let root = dir.path();
        std::fs::create_dir(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/a.md"), "snapshot\n").unwrap();
        std::fs::create_dir(root.join("member")).unwrap();
        std::fs::write(root.join("member/a.txt"), "member\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let exclude = vec!["member".to_string()];
        let before = repo.snapshot_excluding("before", &exclude).await.unwrap();

        std::fs::remove_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs"), "plain file\n").unwrap();
        std::fs::write(root.join("member/a.txt"), "changed\n").unwrap();

        repo.restore_excluding(&before, &exclude).await.unwrap();
        assert!(root.join("docs").is_dir(), "snapshot folder is back");
        assert_eq!(std::fs::read_to_string(root.join("docs/a.md")).unwrap(), "snapshot\n");
        assert_eq!(std::fs::read_to_string(root.join("member/a.txt")).unwrap(), "changed\n", "excluded tree is left alone");
    }

    #[tokio::test]
    async fn diff_can_skip_patch_and_scope_to_path() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let before = repo.snapshot("before").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "one\nthree\n").unwrap();
        let after = repo.snapshot("after").await.unwrap();

        let summary = repo.diff_with_options(&before, &after, false, None).await.unwrap();
        assert_eq!(summary.files.len(), 2);
        assert!(summary.patch.is_empty());

        let file = repo.diff_with_options(&before, &after, true, Some("a.txt")).await.unwrap();
        assert_eq!(file.files.len(), 1);
        assert_eq!(file.files[0].path, "a.txt");
        assert!(file.patch.contains("+two"));
        assert!(!file.patch.contains("b.txt"));
        assert!(!file.patch_truncated);
    }

    #[tokio::test]
    async fn diff_flags_generated_files_by_name_and_by_header() {
        let (dir, repo) = init_repo().await;
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(dir.path().join("src/locking.ts"), "export const locking = true\n").unwrap();
        std::fs::write(dir.path().join("src/api.ts"), "// Code generated by the schema tool. DO NOT EDIT.\nexport const a = 1\n").unwrap();
        std::fs::write(dir.path().join("Cargo.lock"), "version = 3\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let before = repo.snapshot("before").await.unwrap();
        // The generated header itself does not change; only a body line does.
        std::fs::write(dir.path().join("src/api.ts"), "// Code generated by the schema tool. DO NOT EDIT.\nexport const a = 2\n").unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
        std::fs::write(dir.path().join("src/locking.ts"), "export const locking = false\n").unwrap();
        std::fs::write(dir.path().join("Cargo.lock"), "version = 4\n").unwrap();
        let after = repo.snapshot("after").await.unwrap();

        let diff = repo.diff_with_options(&before, &after, false, None).await.unwrap();
        let flag = |path: &str| diff.files.iter().find(|f| f.path == path).unwrap().generated;
        assert!(flag("Cargo.lock"), "lockfile by name");
        assert!(flag("src/api.ts"), "generated-code header");
        assert!(!flag("src/main.rs"), "hand-written source");
        assert!(!flag("src/locking.ts"), "name similarity alone never classifies");
    }

    #[test]
    fn numstat_new_path_preserves_literal_braces_and_expands_renames() {
        assert_eq!(
            numstat_new_path("cache/{6AF0698E-D558-4F6E-9B3C-3716689AF493}.2.db"),
            "cache/{6AF0698E-D558-4F6E-9B3C-3716689AF493}.2.db"
        );
        assert_eq!(numstat_new_path("old.png => new.png"), "new.png");
        assert_eq!(numstat_new_path("assets/{old => new}/icon.png"), "assets/new/icon.png");
        assert_eq!(numstat_new_path("dir/{old => }/file.bin"), "dir/file.bin");
    }

    #[tokio::test]
    async fn blob_info_and_bytes_read_binary_and_reject_bad_args() {
        let (dir, repo) = init_repo().await;
        let payload: Vec<u8> = b"\x89PNG\r\n\x1a\nhello-binary".to_vec();
        let guid_name = "{6AF0698E-D558-4F6E-9B3C-3716689AF493}.db";
        std::fs::write(dir.path().join("shot.png"), &payload).unwrap();
        std::fs::write(dir.path().join(guid_name), b"SQLite format 3\0data").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let before = repo.head().await.unwrap();

        std::fs::remove_file(dir.path().join(guid_name)).unwrap();
        let after = repo.snapshot("after").await.unwrap();
        let diff = repo.diff_with_options(&before, &after, false, None).await.unwrap();
        let deleted = diff.files.iter().find(|f| f.path == guid_name).unwrap();
        assert!(deleted.binary, "deleted brace-named .db file must be marked binary");

        let info = repo.blob_info(&before, "shot.png", 8).await.unwrap().unwrap();
        assert_eq!(info.size, payload.len() as u64);
        assert_eq!(info.header, &payload[..8]);
        assert!(is_valid_oid(&info.oid));

        let data = repo.blob_bytes(&before, "shot.png", 1024).await.unwrap().unwrap();
        assert_eq!(data.bytes, payload);
        assert!(matches!(repo.blob_bytes(&before, "shot.png", 4).await, Err(BlobReadError::TooLarge { .. })));
        assert!(repo.blob_info(&after, guid_name, 8).await.unwrap().is_none());
        assert!(matches!(repo.blob_info("HEAD", "shot.png", 8).await, Err(BlobReadError::InvalidArg)));
        assert!(matches!(repo.blob_info(&before, "../secret", 8).await, Err(BlobReadError::InvalidArg)));
    }

    #[tokio::test]
    async fn oversized_patch_is_transport_bounded_without_losing_stats() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("large.txt"), "before\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let before = repo.snapshot("before").await.unwrap();
        let contents = (0..30_000).map(|line| format!("{line:05} {}\n", "x".repeat(48))).collect::<String>();
        std::fs::write(dir.path().join("large.txt"), contents).unwrap();
        let after = repo.snapshot("after").await.unwrap();

        let diff = repo.diff_with_options(&before, &after, true, Some("large.txt")).await.unwrap();
        assert_eq!(diff.patch.len(), MAX_PATCH_BYTES);
        assert!(diff.patch_truncated);
        assert_eq!(diff.files[0].additions, 30_000);
    }

    #[tokio::test]
    async fn legacy_encoded_files_diff_as_readable_text() {
        let (dir, repo) = init_repo().await;
        // 첫째 줄 in CP949, plus a binary file whose bytes are not text.
        std::fs::write(dir.path().join("kr.txt"), b"\xC3\xB9\xC2\xB0 \xC1\xD9\n").unwrap();
        std::fs::write(dir.path().join("blob.bin"), [0x00, 0x9F, 0xFF, 0x10]).unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let before = repo.snapshot("before").await.unwrap();
        // 둘째 줄 in CP949.
        std::fs::write(dir.path().join("kr.txt"), b"\xB5\xD1\xC2\xB0 \xC1\xD9\n").unwrap();
        std::fs::write(dir.path().join("blob.bin"), [0x00, 0x9F, 0xFE, 0x10]).unwrap();
        let after = repo.snapshot("after").await.unwrap();

        let diff = repo.diff(&before, &after).await.unwrap();
        let kr = diff.files.iter().find(|f| f.path == "kr.txt").unwrap();
        assert_eq!((kr.additions, kr.deletions, kr.binary), (1, 1, false));
        assert!(diff.patch.contains("-첫째 줄"), "{}", diff.patch);
        assert!(diff.patch.contains("+둘째 줄"), "{}", diff.patch);
        assert!(!diff.patch.contains('\u{FFFD}'), "{}", diff.patch);
        // Binary detection still wins over decoding.
        let blob = diff.files.iter().find(|f| f.path == "blob.bin").unwrap();
        assert!(blob.binary);
        assert!(diff.patch.contains("Binary files"), "{}", diff.patch);

        // The working-tree diff decodes the same way (the tree still
        // holds 둘째 줄 against HEAD's 첫째 줄).
        let working = repo.diff_uncommitted(false, Some("kr.txt"), MAX_PATCH_BYTES).await.unwrap();
        assert!(working.patch.contains("+둘째 줄"), "{}", working.patch);
        assert_eq!(working.files[0].additions, 1);
    }

    fn sparse_file(path: &Path, bytes: u64) {
        std::fs::File::create(path).unwrap().set_len(bytes).unwrap();
    }

    #[tokio::test]
    async fn snapshot_index_is_kept_and_follows_ignore_changes() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        std::fs::write(dir.path().join("notes.scratch"), "untracked\n").unwrap();
        let first = repo.snapshot("first").await.unwrap();
        assert!(repo.git_dir().await.unwrap().join(SNAPSHOT_INDEX).exists());
        assert_eq!(repo.git(&["show", &format!("{first}:notes.scratch")]).await.unwrap(), "untracked");

        // Unchanged files give the same tree from the kept index.
        let again = repo.snapshot("again").await.unwrap();
        let tree = |commit: &str| format!("{commit}^{{tree}}");
        assert_eq!(repo.git(&["rev-parse", &tree(&first)]).await.unwrap(), repo.git(&["rev-parse", &tree(&again)]).await.unwrap());

        // A file ignored since the last snapshot leaves it, and a force-added
        // ignored file joins it.
        std::fs::write(dir.path().join(".git/info/exclude"), "*.scratch\n").unwrap();
        std::fs::write(dir.path().join("kept.scratch"), "forced\n").unwrap();
        repo.git(&["add", "-f", "kept.scratch"]).await.unwrap();
        let later = repo.snapshot("later").await.unwrap();
        let files = repo.git(&["ls-tree", "-r", "--name-only", &later]).await.unwrap();
        assert_eq!(files.lines().collect::<Vec<_>>(), ["a.txt", "kept.scratch"], "{files}");
    }

    #[tokio::test]
    async fn subfolder_snapshots_keep_their_own_index_and_take_outside_entries_from_the_user_index() {
        let (dir, root) = init_repo().await;
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("outside.txt"), "v1\n").unwrap();
        std::fs::write(dir.path().join("gone.txt"), "x\n").unwrap();
        std::fs::write(dir.path().join("sub/in.txt"), "a\n").unwrap();
        root.git(&["add", "."]).await.unwrap();
        root.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let sub = Repo::new(dir.path().join("sub"));
        let git_dir = root.git_dir().await.unwrap();

        std::fs::write(dir.path().join("sub/new.txt"), "untracked\n").unwrap();
        sub.snapshot("first").await.unwrap();
        let kept = git_dir.join(snapshot_index_name("sub/"));
        assert!(kept.exists() && !git_dir.join(SNAPSHOT_INDEX).exists(), "a subfolder keeps its own index");

        // The user stages a change, adds a file and removes one outside the
        // folder; unstaged edits outside it stay out, as with a fresh seed.
        std::fs::write(dir.path().join("outside.txt"), "v2\n").unwrap();
        std::fs::write(dir.path().join("added.txt"), "new\n").unwrap();
        root.git(&["add", "outside.txt", "added.txt"]).await.unwrap();
        root.git(&["rm", "-q", "gone.txt"]).await.unwrap();
        std::fs::write(dir.path().join("outside.txt"), "v3 unstaged\n").unwrap();
        std::fs::write(dir.path().join("sub/in.txt"), "b\n").unwrap();
        let second = sub.snapshot("second").await.unwrap();
        let at = |path: &str| format!("{second}:{path}");
        assert_eq!(root.git(&["show", &at("outside.txt")]).await.unwrap(), "v2");
        assert_eq!(root.git(&["show", &at("added.txt")]).await.unwrap(), "new");
        assert_eq!(root.git(&["show", &at("sub/in.txt")]).await.unwrap(), "b");
        assert_eq!(root.git(&["show", &at("sub/new.txt")]).await.unwrap(), "untracked");
        assert!(root.git(&["show", &at("gone.txt")]).await.is_err());

        // A root snapshot sees the working tree everywhere.
        let full = root.snapshot("root").await.unwrap();
        assert_eq!(root.git(&["show", &format!("{full}:outside.txt")]).await.unwrap(), "v3 unstaged");
        assert!(git_dir.join(SNAPSHOT_INDEX).exists());
    }

    #[tokio::test]
    async fn a_broken_kept_index_falls_back_to_a_fresh_seed() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        repo.snapshot("first").await.unwrap();
        let kept = repo.git_dir().await.unwrap().join(SNAPSHOT_INDEX);
        std::fs::write(&kept, "not an index").unwrap();
        let second = repo.snapshot("second").await.unwrap();
        assert_eq!(repo.git(&["show", &format!("{second}:a.txt")]).await.unwrap(), "one");
        // The next snapshot reuses the index the fallback kept.
        assert_ne!(std::fs::read(&kept).unwrap(), b"not an index");
        repo.snapshot("third").await.unwrap();
    }

    #[tokio::test]
    async fn large_untracked_paths_are_left_out_named_and_kept_on_restore() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let big = dir.path().join("previews");
        std::fs::create_dir_all(big.join("run")).unwrap();
        sparse_file(&big.join("run/one.mov"), SNAPSHOT_SKIP_BYTES / 2);
        sparse_file(&big.join("two.mov"), SNAPSHOT_SKIP_BYTES / 2);
        std::fs::write(dir.path().join("grows.bin"), "small").unwrap();
        let before = repo.snapshot("before").await.unwrap();
        let files = repo.git(&["ls-tree", "-r", "--name-only", &before]).await.unwrap();
        assert_eq!(files.lines().collect::<Vec<_>>(), ["a.txt", "grows.bin"], "{files}");
        assert_eq!(repo.snapshot_skipped(&before).await.unwrap(), ["previews"]);

        // A file that grows past the limit leaves the next snapshot.
        sparse_file(&dir.path().join("grows.bin"), SNAPSHOT_SKIP_BYTES);
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        let after = repo.snapshot("after").await.unwrap();
        let mut skipped = repo.snapshot_skipped(&after).await.unwrap();
        skipped.sort();
        assert_eq!(skipped, ["grows.bin", "previews"]);
        let message = repo.git(&["log", "-1", "--format=%B", &after]).await.unwrap();
        assert!(message.contains("Koko-Skipped: previews (100 MB or more, not snapshotted)"), "{message}");

        // Restoring keeps what was left out, and large untracked files made
        // since, instead of cleaning them away; snapshotted files come back.
        sparse_file(&dir.path().join("fresh.mov"), SNAPSHOT_SKIP_BYTES);
        std::fs::write(dir.path().join("fresh.txt"), "small").unwrap();
        repo.restore(&before).await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "one\n");
        assert_eq!(std::fs::read_to_string(dir.path().join("grows.bin")).unwrap(), "small");
        assert!(big.join("run/one.mov").exists() && big.join("two.mov").exists());
        assert!(dir.path().join("fresh.mov").exists());
        assert!(!dir.path().join("fresh.txt").exists());
    }

    /// Times snapshots of a real repository: `KOKO_SNAPSHOT_BENCH=<repo>
    /// cargo test -p koko-git snapshot_bench -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn snapshot_bench() {
        let Ok(path) = std::env::var("KOKO_SNAPSHOT_BENCH") else { return };
        let repo = Repo::new(&path);
        let objects = |label: &str| {
            let out = std::process::Command::new("du").args(["-sk", ".git/objects"]).current_dir(&path).output().unwrap();
            eprintln!("{label}: .git/objects {}", String::from_utf8_lossy(&out.stdout).trim());
        };
        objects("start");
        for run in ["first", "unchanged", "one edit"] {
            if run == "one edit" {
                std::fs::write(std::path::Path::new(&path).join("bench-edit.txt"), uuid::Uuid::new_v4().to_string()).unwrap();
            }
            let started = std::time::Instant::now();
            let commit = repo.snapshot("bench").await.unwrap();
            eprintln!("{run}: {} ms ({commit})", started.elapsed().as_millis());
        }
        objects("end");
    }

    #[tokio::test]
    async fn snapshot_works_without_head() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("x"), "1").unwrap();
        let c = repo.snapshot("s").await.unwrap();
        assert_eq!(c.len(), 40);
    }

    #[tokio::test]
    async fn snapshot_preserves_staged_and_unstaged_index_state() {
        let (dir, repo) = init_repo().await;
        let path = dir.path().join("a.txt");
        std::fs::write(&path, "committed\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        std::fs::write(&path, "staged value\n").unwrap();
        repo.git(&["add", "a.txt"]).await.unwrap();
        std::fs::write(&path, "working value\n").unwrap();
        let status_before = repo.git(&["status", "--porcelain=v1"]).await.unwrap();

        let snapshot = repo.snapshot("snapshot").await.unwrap();

        assert_eq!(repo.git(&["status", "--porcelain=v1"]).await.unwrap(), status_before);
        assert_eq!(repo.git(&["show", &format!("{snapshot}:a.txt")]).await.unwrap(), "working value");
    }

    #[tokio::test]
    async fn state_queries_report_clean_ancestry_and_diffstat() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let base = repo.rev_parse("HEAD").await.unwrap();
        assert!(repo.is_clean().await.unwrap());

        std::fs::write(dir.path().join("new.txt"), "hi\n").unwrap();
        assert!(!repo.is_clean().await.unwrap(), "untracked files make the tree dirty");
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "more"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\nthree\n").unwrap();
        repo.git(&["commit", "-q", "-am", "edit"]).await.unwrap();
        let head = repo.rev_parse("HEAD").await.unwrap();

        assert!(repo.is_ancestor(&base, &head).await.unwrap());
        assert!(!repo.is_ancestor(&head, &base).await.unwrap());
        assert!(repo.is_ancestor(&head, &head).await.unwrap());
        assert!(repo.is_ancestor("does-not-exist", &head).await.is_err());
        assert_eq!(repo.diffstat(&base, &head).await.unwrap(), DiffStat { files: 2, additions: 3, deletions: 0 });
        assert_eq!(repo.diffstat(&head, &head).await.unwrap(), DiffStat::default());
    }

    #[tokio::test]
    async fn clean_checks_ignore_settings_that_hide_changes() {
        let (sub_dir, sub) = init_repo().await;
        std::fs::write(sub_dir.path().join("f.txt"), "one\n").unwrap();
        sub.git(&["add", "."]).await.unwrap();
        sub.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join(".gitignore"), "ignored.log\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let sub_path = sub_dir.path().to_str().unwrap().to_owned();
        repo.git(&["-c", "protocol.file.allow=always", "submodule", "add", "-q", &sub_path, "sub"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "add sub"]).await.unwrap();
        // Hide untracked files and submodule changes, as a person may for a
        // readable status. Guards must still see the real state.
        repo.git(&["config", "status.showUntrackedFiles", "no"]).await.unwrap();
        repo.git(&["config", "diff.ignoreSubmodules", "all"]).await.unwrap();
        repo.git(&["config", "submodule.sub.ignore", "all"]).await.unwrap();

        std::fs::write(dir.path().join("ignored.log"), "x\n").unwrap();
        assert!(repo.is_clean().await.unwrap(), "ignored files do not block a clean checkout");
        assert!(repo.status_porcelain(&[]).await.unwrap().is_empty());

        std::fs::write(dir.path().join("new.txt"), "hi\n").unwrap();
        assert!(!repo.is_clean().await.unwrap(), "hidden untracked file is still a change");
        assert_eq!(repo.status_porcelain(&[]).await.unwrap(), ["?? new.txt"]);
        std::fs::remove_file(dir.path().join("new.txt")).unwrap();

        std::fs::write(dir.path().join("sub/f.txt"), "edited\n").unwrap();
        assert!(!repo.is_clean().await.unwrap(), "ignored submodule edit is still a change");
        assert_eq!(repo.status_porcelain(&[]).await.unwrap(), [" M sub"]);
        let entries = repo.status_entries().await.unwrap();
        assert!(entries.iter().any(|entry| entry.path == "sub"), "{entries:?}");
    }

    #[tokio::test]
    async fn fetch_lists_new_remote_branches_and_switch_tracks_them() {
        let (upstream_dir, upstream) = init_repo().await;
        std::fs::write(upstream_dir.path().join("a.txt"), "one\n").unwrap();
        upstream.git(&["add", "."]).await.unwrap();
        upstream.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let clone_dir = tempfile::tempdir().unwrap();
        let clone_path = clone_dir.path().join("clone");
        upstream.git(&["clone", "-q", &upstream_dir.path().to_string_lossy(), &clone_path.to_string_lossy()]).await.unwrap();
        let clone = Repo::new(&clone_path);
        assert!(clone.remote_branches().await.unwrap().iter().all(|b| !b.name.ends_with("/HEAD")));

        upstream.git(&["branch", "feature/new"]).await.unwrap();
        assert!(clone.remote_branches().await.unwrap().iter().all(|b| b.name != "origin/feature/new"));
        clone.fetch_all().await.unwrap();
        assert!(clone.remote_branches().await.unwrap().iter().any(|b| b.name == "origin/feature/new"));

        let tree = clone_dir.path().join("tree");
        clone.worktree_add(&tree, "koko/child", Some("origin/feature/new")).await.unwrap();
        assert!(
            Repo::new(&tree).git(&["rev-parse", "--abbrev-ref", "@{upstream}"]).await.is_err(),
            "the worktree's branch has no upstream"
        );

        clone.switch("origin/feature/new").await.unwrap();
        assert_eq!(clone.current_branch().await.as_deref(), Some("feature/new"));
        assert_eq!(clone.git(&["rev-parse", "--abbrev-ref", "@{upstream}"]).await.unwrap(), "origin/feature/new");
    }

    #[tokio::test]
    async fn switching_refuses_to_overwrite_an_ignored_local_file() {
        // The origin's `other` tracks `.env`; `main` ignores it. A clone
        // holding a private ignored `.env` must keep it, and stay on
        // `main`, whichever way the switch to `other` is asked for.
        let (origin_dir, origin) = init_repo().await;
        origin.git(&["symbolic-ref", "HEAD", "refs/heads/main"]).await.unwrap();
        std::fs::write(origin_dir.path().join(".gitignore"), ".env\nlocal.log\n").unwrap();
        origin.git(&["add", "."]).await.unwrap();
        origin.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        origin.git(&["branch", "plain"]).await.unwrap();
        origin.git(&["switch", "-q", "-c", "other"]).await.unwrap();
        std::fs::write(origin_dir.path().join(".env"), "tracked\n").unwrap();
        origin.git(&["add", "-f", ".env"]).await.unwrap();
        origin.git(&["commit", "-q", "-m", "tracked env"]).await.unwrap();
        origin.git(&["switch", "-q", "main"]).await.unwrap();

        let clone_dir = tempfile::tempdir().unwrap();
        let clone_path = clone_dir.path().join("clone");
        origin.git(&["clone", "-q", &origin_dir.path().to_string_lossy(), &clone_path.to_string_lossy()]).await.unwrap();
        let clone = Repo::new(&clone_path);
        std::fs::write(clone_path.join(".env"), "local secret\n").unwrap();
        std::fs::write(clone_path.join("local.log"), "local\n").unwrap();

        // A remote branch that would create a tracking branch refuses,
        // names the file, and creates no local branch.
        let error = clone.switch("origin/other").await.unwrap_err().to_string();
        assert!(error.contains(".env"), "{error}");
        assert_eq!(clone.current_branch().await.as_deref(), Some("main"));
        assert_eq!(std::fs::read_to_string(clone_path.join(".env")).unwrap(), "local secret\n");
        assert!(clone.rev_parse("refs/heads/other").await.is_err(), "no tracking branch was created");

        // A local branch tracking the same path refuses the same way.
        clone.git(&["branch", "other", "origin/other"]).await.unwrap();
        let error = clone.switch("other").await.unwrap_err().to_string();
        assert!(error.contains(".env"), "{error}");
        assert_eq!(clone.current_branch().await.as_deref(), Some("main"));
        assert_eq!(std::fs::read_to_string(clone_path.join(".env")).unwrap(), "local secret\n");

        // Creating a branch from that commit refuses too, creating nothing.
        let error = clone.create_branch("created", Some("other")).await.unwrap_err().to_string();
        assert!(error.contains(".env"), "{error}");
        assert!(clone.rev_parse("refs/heads/created").await.is_err(), "no branch was created");
        assert_eq!(std::fs::read_to_string(clone_path.join(".env")).unwrap(), "local secret\n");

        // An ordinary switch still works with ignored files present when
        // the target tracks neither of them, and keeps both files.
        clone.switch("plain").await.unwrap();
        assert_eq!(clone.current_branch().await.as_deref(), Some("plain"));
        assert_eq!(std::fs::read_to_string(clone_path.join(".env")).unwrap(), "local secret\n");
        assert_eq!(std::fs::read_to_string(clone_path.join("local.log")).unwrap(), "local\n");
    }

    /// A clone whose local `main` can fall behind, run ahead, or diverge
    /// from the origin it was cloned from. Returns the origin, the clone,
    /// and the commit both started at.
    async fn clone_with_origin() -> (tempfile::TempDir, Repo, tempfile::TempDir, Repo, String) {
        let (origin_dir, origin) = init_repo().await;
        origin.git(&["symbolic-ref", "HEAD", "refs/heads/main"]).await.unwrap();
        std::fs::write(origin_dir.path().join("a.txt"), "one\n").unwrap();
        origin.git(&["add", "."]).await.unwrap();
        origin.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let start = origin.rev_parse("HEAD").await.unwrap();
        let clone_dir = tempfile::tempdir().unwrap();
        let clone_path = clone_dir.path().join("clone");
        origin.git(&["clone", "-q", &origin_dir.path().to_string_lossy(), &clone_path.to_string_lossy()]).await.unwrap();
        let clone = Repo::new(&clone_path);
        clone.git(&["config", "user.email", "t@t"]).await.unwrap();
        clone.git(&["config", "user.name", "t"]).await.unwrap();
        (origin_dir, origin, clone_dir, clone, start)
    }

    async fn commit_named_file(repo: &Repo, dir: &Path, name: &str, text: &str, message: &str) -> String {
        std::fs::write(dir.join(name), text).unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", message]).await.unwrap();
        repo.rev_parse("HEAD").await.unwrap()
    }

    #[tokio::test]
    async fn a_base_only_behind_starts_at_the_fetched_remote_tip_without_moving_local() {
        let (origin_dir, origin, _clone_dir, clone, start) = clone_with_origin().await;
        let fresh = commit_named_file(&origin, origin_dir.path(), "b.txt", "two\n", "second").await;
        let bound = std::time::Duration::from_secs(10);
        // With the fetch on, the start is the newest remote commit and the
        // local branch stays where it was.
        assert_eq!(clone.fresh_base_start("main", true, bound).await, fresh);
        assert_eq!(clone.rev_parse("refs/heads/main").await.unwrap(), start);
        // Comparisons use the same remote tip while the local base is behind.
        assert_eq!(clone.comparison_base("main").await.as_deref(), Some(fresh.as_str()));
        // With the fetch off, no fetch happens and the local branch stands.
        let newer = commit_named_file(&origin, origin_dir.path(), "c.txt", "three\n", "third").await;
        assert_eq!(clone.fresh_base_start("main", false, bound).await, "refs/heads/main");
        assert_eq!(clone.rev_parse("refs/remotes/origin/main").await.unwrap(), fresh, "the remote-tracking ref did not move");
        assert_ne!(fresh, newer);
    }

    #[tokio::test]
    async fn a_base_ahead_or_diverged_starts_from_the_local_commit() {
        let (origin_dir, origin, clone_dir, clone, _start) = clone_with_origin().await;
        let bound = std::time::Duration::from_secs(10);
        // Unpushed local commits: the local tip wins even after a fetch.
        let local = commit_named_file(&clone, &clone_dir.path().join("clone"), "local.txt", "mine\n", "local").await;
        assert_eq!(clone.fresh_base_start("main", true, bound).await, local);
        // Diverged: the remote moved too, and the local tip still wins, for
        // the start and for comparisons.
        commit_named_file(&origin, origin_dir.path(), "theirs.txt", "theirs\n", "theirs").await;
        assert_eq!(clone.fresh_base_start("main", true, bound).await, local);
        assert_eq!(clone.comparison_base("main").await.as_deref(), Some(local.as_str()));
    }

    #[tokio::test]
    async fn an_unreachable_remote_still_starts_from_the_last_fetched_tip() {
        let (origin_dir, origin, _clone_dir, clone, _start) = clone_with_origin().await;
        let fresh = commit_named_file(&origin, origin_dir.path(), "b.txt", "two\n", "second").await;
        let bound = std::time::Duration::from_secs(10);
        assert_eq!(clone.fresh_base_start("main", true, bound).await, fresh);
        // The remote goes away: the fetch fails silently and the last
        // fetched tip is still the start, never an error.
        clone.git(&["remote", "set-url", "origin", "/nonexistent/koko-718"]).await.unwrap();
        assert_eq!(clone.fresh_base_start("main", true, bound).await, fresh);
        // A base that exists nowhere comes back qualified, so creation
        // fails on the missing branch instead of starting from a tag.
        assert_eq!(clone.fresh_base_start("nope", true, bound).await, "refs/heads/nope");
        assert_eq!(clone.comparison_base("nope").await, None);
    }

    #[tokio::test]
    async fn a_tag_sharing_the_base_name_never_shadows_the_branch() {
        let (_origin_dir, _origin, clone_dir, clone, start) = clone_with_origin().await;
        // A tag named like the base branch, left at the older commit while
        // the branch moves on. A bare `main` start would resolve to the tag
        // or fail as ambiguous; the qualified branch ref must win.
        clone.git(&["tag", "main", &start]).await.unwrap();
        let local = commit_named_file(&clone, &clone_dir.path().join("clone"), "local.txt", "mine\n", "local").await;
        let bound = std::time::Duration::from_secs(10);
        let start_ref = clone.fresh_base_start("main", false, bound).await;
        assert_eq!(start_ref, "refs/heads/main");
        let tree = clone_dir.path().join("tree-tag");
        clone.worktree_add(&tree, "koko/tag-shadow", Some(&start_ref)).await.unwrap();
        assert_eq!(Repo::new(&tree).rev_parse("HEAD").await.unwrap(), local);
        assert_ne!(local, start);
    }

    #[tokio::test]
    async fn head_state_reports_the_checked_out_branch_or_the_detached_commit() {
        let (dir, repo) = init_repo().await;
        repo.git(&["symbolic-ref", "HEAD", "refs/heads/main"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();

        let head = repo.head_state().await;
        assert_eq!(head.branch.as_deref(), Some("feature"));
        assert_eq!(head.detached_commit, None);

        // A diff carries the same live state, read when it is taken.
        let before = repo.snapshot("before").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        let after = repo.snapshot("after").await.unwrap();
        let diff = repo.diff(&before, &after).await.unwrap();
        assert_eq!(diff.head.as_ref().and_then(|h| h.branch.as_deref()), Some("feature"));

        let commit = repo.head().await.unwrap();
        repo.git(&["checkout", "-q", "--detach"]).await.unwrap();
        let head = repo.head_state().await;
        assert_eq!(head.branch, None, "detached HEAD is not a branch name");
        assert_eq!(head.detached_commit.as_deref(), Some(commit.as_str()));
    }

    #[tokio::test]
    async fn delete_branch_refuses_unmerged_unless_forced() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        std::fs::write(dir.path().join("b.txt"), "two\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "feature work"]).await.unwrap();
        repo.git(&["checkout", "-q", "-"]).await.unwrap();

        assert!(repo.delete_branch("feature", false).await.is_err());
        repo.git(&["merge", "-q", "--no-ff", "-m", "merge", "feature"]).await.unwrap();
        repo.delete_branch("feature", false).await.unwrap();
        assert!(repo.branches().await.unwrap().iter().all(|branch| branch.name != "feature"));

        repo.git(&["branch", "scratch"]).await.unwrap();
        repo.delete_branch("scratch", true).await.unwrap();
    }

    #[tokio::test]
    async fn delete_created_branch_only_undoes_the_branch_it_made() {
        let (dir, repo) = init_repo().await;
        let source = commit_file(&dir, &repo, "a.txt", "one\n", "init").await;
        let gone = dir.path().join("gone");

        // The plain case: still at the source commit, folder gone.
        repo.git(&["branch", "koko/made", &source]).await.unwrap();
        assert!(repo.delete_created_branch("koko/made", &source, Some(&gone)).await);
        assert!(repo.rev_parse("refs/heads/koko/made").await.is_err());

        // Moved since creation: somebody else's work now, it survives.
        repo.git(&["branch", "koko/moved", &source]).await.unwrap();
        let moved = commit_file(&dir, &repo, "b.txt", "two\n", "later").await;
        repo.git(&["update-ref", "refs/heads/koko/moved", &moved]).await.unwrap();
        assert!(!repo.delete_created_branch("koko/moved", &source, Some(&gone)).await);
        assert_eq!(repo.rev_parse("refs/heads/koko/moved").await.unwrap(), moved);

        // Folder still there, symbolic ref, and checked out elsewhere: kept.
        repo.git(&["branch", "koko/kept", &source]).await.unwrap();
        assert!(!repo.delete_created_branch("koko/kept", &source, Some(dir.path())).await);
        repo.git(&["symbolic-ref", "refs/heads/koko/alias", "refs/heads/koko/kept"]).await.unwrap();
        assert!(!repo.delete_created_branch("koko/alias", &source, Some(&gone)).await);
        let tree = dir.path().join("tree");
        repo.git(&["worktree", "add", &tree.to_string_lossy(), "koko/kept"]).await.unwrap();
        assert!(!repo.delete_created_branch("koko/kept", &source, Some(&gone)).await);
        assert!(repo.rev_parse("refs/heads/koko/kept").await.is_ok());
    }

    async fn commit_file(dir: &tempfile::TempDir, repo: &Repo, name: &str, content: &str, message: &str) -> String {
        std::fs::write(dir.path().join(name), content).unwrap();
        repo.git(&["add", name]).await.unwrap();
        repo.git(&["commit", "-q", "-m", message]).await.unwrap();
        repo.rev_parse("HEAD").await.unwrap()
    }

    /// Main advanced past the fork point; `feature` holds two commits
    /// (a.txt a->b, then b.txt) that main does not have yet.
    async fn landing_repo() -> (tempfile::TempDir, Repo, String) {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        commit_file(&dir, &repo, "a.txt", "b\n", "feature one").await;
        commit_file(&dir, &repo, "b.txt", "x\n", "feature two").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        commit_file(&dir, &repo, "c.txt", "main\n", "main work").await;
        (dir, repo, main)
    }

    #[tokio::test]
    async fn landing_recognizes_ancestor_merge() {
        let (_dir, repo, _main) = landing_repo().await;
        repo.git(&["merge", "-q", "--no-ff", "-m", "merge", "feature"]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::Ancestor));
    }

    #[tokio::test]
    async fn landing_recognizes_squash() {
        let (_dir, repo, _main) = landing_repo().await;
        repo.git(&["merge", "-q", "--squash", "feature"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "squashed"]).await.unwrap();
        assert!(!repo.is_ancestor("feature", "HEAD").await.unwrap());
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::TreeContained));
    }

    #[tokio::test]
    async fn landing_recognizes_rebased_series() {
        let (_dir, repo, _main) = landing_repo().await;
        let first = repo.rev_parse("feature~1").await.unwrap();
        let second = repo.rev_parse("feature").await.unwrap();
        repo.git(&["cherry-pick", &first, &second]).await.unwrap();
        assert!(!repo.is_ancestor("feature", "HEAD").await.unwrap());
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::TreeContained));
    }

    #[tokio::test]
    async fn landing_recognizes_single_cherry_pick() {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        let picked = commit_file(&dir, &repo, "a.txt", "b\n", "feature work").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        commit_file(&dir, &repo, "c.txt", "main\n", "main work").await;
        repo.git(&["cherry-pick", &picked]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::TreeContained));
    }

    #[tokio::test]
    async fn landing_rejects_partially_landed_series() {
        let (_dir, repo, _main) = landing_repo().await;
        let first = repo.rev_parse("feature~1").await.unwrap();
        repo.git(&["cherry-pick", &first]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn landing_rejects_extra_commit_on_landed_series() {
        let (dir, repo, main) = landing_repo().await;
        let first = repo.rev_parse("feature~1").await.unwrap();
        let second = repo.rev_parse("feature").await.unwrap();
        repo.git(&["cherry-pick", &first, &second]).await.unwrap();
        repo.git(&["checkout", "-q", "feature"]).await.unwrap();
        commit_file(&dir, &repo, "d.txt", "extra\n", "extra work").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn landing_rejects_reverted_landing() {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        let picked = commit_file(&dir, &repo, "a.txt", "b\n", "feature work").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        // Advance main first: a cherry-pick onto the fork point would
        // fast-forward and make the branch a plain ancestor.
        commit_file(&dir, &repo, "c.txt", "main\n", "main work").await;
        repo.git(&["cherry-pick", &picked]).await.unwrap();
        repo.git(&["revert", "--no-edit", "HEAD"]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn landing_recognizes_landed_then_edited_lines() {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        let picked = commit_file(&dir, &repo, "a.txt", "b\n", "feature work").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        commit_file(&dir, &repo, "c.txt", "main\n", "main work").await;
        repo.git(&["cherry-pick", &picked]).await.unwrap();
        commit_file(&dir, &repo, "a.txt", "c\n", "follow-up edit").await;
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::PatchEquivalent));
    }

    #[tokio::test]
    async fn landing_recognizes_matching_tip_tree_from_different_patches() {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        commit_file(&dir, &repo, "a.txt", "b\n", "step one").await;
        commit_file(&dir, &repo, "a.txt", "c\n", "step two").await;
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        commit_file(&dir, &repo, "a.txt", "c\n", "direct").await;
        let feature_tree = repo.git(&["rev-parse", "feature^{tree}"]).await.unwrap();
        assert_eq!(feature_tree, repo.git(&["rev-parse", "HEAD^{tree}"]).await.unwrap());
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::TreeContained));
    }

    #[tokio::test]
    async fn landing_handles_binary_changes_by_tree() {
        let (dir, repo) = init_repo().await;
        commit_file(&dir, &repo, "a.txt", "a\n", "init").await;
        let main = repo.current_branch().await.unwrap();
        repo.git(&["checkout", "-q", "-b", "feature"]).await.unwrap();
        std::fs::write(dir.path().join("bin.dat"), [0u8, 159, 146, 150]).unwrap();
        repo.git(&["add", "bin.dat"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "binary"]).await.unwrap();
        let picked = repo.rev_parse("HEAD").await.unwrap();
        repo.git(&["checkout", "-q", &main]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), None, "unlanded binary work stays unmerged");
        commit_file(&dir, &repo, "c.txt", "main\n", "main work").await;
        repo.git(&["cherry-pick", &picked]).await.unwrap();
        assert_eq!(repo.branch_landing("feature", "HEAD").await.unwrap(), Some(Landing::TreeContained));
    }

    #[tokio::test]
    async fn delete_branch_landed_deletes_squash_landed_and_refuses_unlanded() {
        let (_dir, repo, _main) = landing_repo().await;
        assert!(repo.delete_branch_landed("feature", "HEAD").await.is_err());
        assert!(repo.rev_parse("feature").await.is_ok(), "refused deletion keeps the branch");
        repo.git(&["merge", "-q", "--squash", "feature"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "squashed"]).await.unwrap();
        assert!(repo.delete_branch("feature", false).await.is_err(), "plain -d cannot delete a squash-landed branch");
        assert_eq!(repo.delete_branch_landed("feature", "HEAD").await.unwrap(), Landing::TreeContained);
        assert!(repo.rev_parse("feature").await.is_err());
    }

    #[tokio::test]
    async fn worktree_seeded_from_a_snapshot_is_clean_and_carries_uncommitted_files() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        std::fs::write(dir.path().join("wip.txt"), "uncommitted\n").unwrap();
        let snapshot = repo.snapshot("base").await.unwrap();

        let parent = tempfile::tempdir().unwrap();
        let worktree = parent.path().join("child");
        repo.worktree_add(&worktree, "koko/child", Some(&snapshot)).await.unwrap();
        let child = Repo::new(&worktree);
        assert_eq!(std::fs::read_to_string(worktree.join("wip.txt")).unwrap(), "uncommitted\n");
        assert!(child.is_clean().await.unwrap());
        assert_eq!(child.rev_parse("HEAD").await.unwrap(), snapshot);
        // No commits beyond the base yet: the branch tip is an ancestor of the base.
        assert!(repo.is_ancestor("koko/child", &snapshot).await.unwrap());
        std::fs::write(worktree.join("scratch"), "x").unwrap();
        assert!(!child.is_clean().await.unwrap());
        repo.worktree_remove(&worktree, true).await.unwrap();
        // The snapshot is a dangling commit, so `-d` sees an unmerged branch.
        assert!(repo.delete_branch("koko/child", false).await.is_err());
        repo.delete_branch("koko/child", true).await.unwrap();
    }

    #[tokio::test]
    async fn forgetting_a_deleted_worktree_lets_its_branch_be_judged() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let wt = tempfile::tempdir().unwrap();
        let path = wt.path().join("child");
        repo.worktree_add(&path, "koko/x", None).await.unwrap();
        std::fs::remove_dir_all(&path).unwrap();
        assert!(repo.git(&["worktree", "list", "--porcelain"]).await.unwrap().contains("koko/x"));
        repo.worktree_forget_missing(&path).await.unwrap();
        assert!(!repo.git(&["worktree", "list", "--porcelain"]).await.unwrap().contains("koko/x"));
        // The branch survives and, with no commits of its own, is an ancestor of HEAD.
        assert!(repo.is_ancestor("koko/x", "HEAD").await.unwrap());
        repo.delete_branch("koko/x", false).await.unwrap();
    }

    #[tokio::test]
    async fn forgetting_one_missing_worktree_leaves_the_other_registered() {
        let (_dir, repo) = committed_repo().await;
        let parent = tempfile::tempdir().unwrap();
        let one = parent.path().join("one");
        let two = parent.path().join("two");
        repo.worktree_add(&one, "koko/one", None).await.unwrap();
        repo.worktree_add(&two, "koko/two", None).await.unwrap();
        std::fs::remove_dir_all(&one).unwrap();
        std::fs::remove_dir_all(&two).unwrap();

        repo.worktree_forget_missing(&one).await.unwrap();
        let list = repo.git(&["worktree", "list", "--porcelain"]).await.unwrap();
        assert!(!list.contains("koko/one"), "{list}");
        // The other missing registration stays, so its branch stays held.
        assert!(list.contains("koko/two"), "{list}");
        assert!(repo.delete_branch("koko/two", true).await.is_err());
        // Restoring the cleared one reuses its branch.
        repo.worktree_add_existing(&one, "koko/one").await.unwrap();
        assert_eq!(std::fs::read_to_string(one.join("a.txt")).unwrap(), "one\n");

        // An empty folder where the other worktree was is not deleted,
        // but its stale registration is forgotten, so restore can reuse
        // the folder and the branch.
        std::fs::create_dir(&two).unwrap();
        repo.worktree_forget_missing(&two).await.unwrap();
        assert!(two.is_dir());
        assert!(!repo.git(&["worktree", "list", "--porcelain"]).await.unwrap().contains("koko/two"));
        repo.worktree_add_existing(&two, "koko/two").await.unwrap();

        // A folder that still exists intact is never cleared.
        repo.worktree_forget_missing(&two).await.unwrap();
        assert!(repo.git(&["worktree", "list", "--porcelain"]).await.unwrap().contains("koko/two"));
        assert_eq!(std::fs::read_to_string(two.join("a.txt")).unwrap(), "one\n");

        // A locked missing worktree stays registered, as with prune.
        repo.git(&["worktree", "lock", &one.to_string_lossy()]).await.unwrap();
        std::fs::remove_dir_all(&one).unwrap();
        repo.worktree_forget_missing(&one).await.unwrap();
        assert!(repo.git(&["worktree", "list", "--porcelain"]).await.unwrap().contains("koko/one"));
    }

    async fn committed_repo() -> (tempfile::TempDir, Repo) {
        let (dir, repo) = init_repo().await;
        repo.git(&["symbolic-ref", "HEAD", "refs/heads/main"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        (dir, repo)
    }

    #[tokio::test]
    async fn status_log_and_diff_describe_the_working_tree() {
        let (dir, repo) = committed_repo().await;
        assert!(repo.status_entries().await.unwrap().is_empty());
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/new.txt"), "n\n").unwrap();
        let entries = repo.status_entries().await.unwrap();
        assert!(entries.contains(&StatusEntry { code: " M".into(), path: "a.txt".into() }), "{entries:?}");
        assert!(entries.contains(&StatusEntry { code: "??".into(), path: "sub/new.txt".into() }), "{entries:?}");

        let diff = repo.diff_uncommitted(false, None, 1024).await.unwrap();
        assert_eq!(diff.files, vec![WorkingDiffFile { path: "a.txt".into(), additions: 1, deletions: 0, binary: false }]);
        assert!(diff.patch.contains("+two"));
        assert!(repo.diff_uncommitted(true, None, 1024).await.unwrap().files.is_empty(), "nothing is staged");
        let tiny = repo.diff_uncommitted(false, Some("a.txt"), 10).await.unwrap();
        assert!(tiny.patch_truncated && tiny.patch.len() <= 10);

        let log = repo.log(5).await.unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!((log[0].subject.as_str(), log[0].author.as_str()), ("init", "t"));
        let (_empty_dir, empty) = init_repo().await;
        assert!(empty.log(5).await.unwrap().is_empty(), "no commits yet");
    }

    #[tokio::test]
    async fn commit_takes_only_the_named_paths_and_uses_the_configured_identity() {
        let (dir, repo) = committed_repo().await;
        std::fs::write(dir.path().join("a.txt"), "changed\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "new\n").unwrap();
        std::fs::write(dir.path().join("c.txt"), "other\n").unwrap();
        let first = repo.commit("only b", Some(&["b.txt".to_string()])).await.unwrap();
        assert_eq!(repo.git(&["show", "--name-only", "--format=%an <%ae>", &first]).await.unwrap(), "t <t@t>\n\nb.txt");
        let left: Vec<_> = repo.status_entries().await.unwrap().into_iter().map(|entry| entry.path).collect();
        assert_eq!(left, vec!["a.txt", "c.txt"]);
        repo.commit("everything else", None).await.unwrap();
        assert!(repo.status_entries().await.unwrap().is_empty());
        assert!(repo.commit("nothing", None).await.is_err());
    }

    #[tokio::test]
    async fn commit_keeps_hash_lines_when_cleanup_is_strip() {
        let (dir, repo) = committed_repo().await;
        repo.git(&["config", "commit.cleanup", "strip"]).await.unwrap();
        std::fs::write(dir.path().join("b.txt"), "new\n").unwrap();
        repo.commit("#123 Fix startup\n\n# note\nBody.", Some(&["b.txt".to_string()])).await.unwrap();
        assert_eq!(repo.git(&["log", "-1", "--format=%B"]).await.unwrap(), "#123 Fix startup\n\n# note\nBody.");
        std::fs::write(dir.path().join("c.txt"), "other\n").unwrap();
        repo.commit("#456 Whole tree\n\nBody.", None).await.unwrap();
        assert_eq!(repo.git(&["log", "-1", "--format=%B"]).await.unwrap(), "#456 Whole tree\n\nBody.");
    }

    #[tokio::test]
    async fn identity_reads_the_configured_values_and_notices_when_missing() {
        let (dir, repo) = committed_repo().await;
        assert_eq!(repo.identity().await, (Some("t".into()), Some("t@t".into())));
        let home = tempfile::tempdir().unwrap();
        let isolated = Repo::new(dir.path()).with_env([
            ("HOME".to_string(), home.path().to_string_lossy().into_owned()),
            ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
            ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
        ]);
        repo.git(&["config", "--unset", "user.name"]).await.unwrap();
        repo.git(&["config", "--unset", "user.email"]).await.unwrap();
        assert_eq!(isolated.identity().await, (None, None));
    }

    #[tokio::test]
    async fn branch_helpers_validate_names_and_spot_the_default_branch() {
        let (_dir, repo) = committed_repo().await;
        assert!(repo.is_valid_branch_name("feature/x").await);
        for bad in ["-x", "a b", "a..b", "", "x.lock"] {
            assert!(!repo.is_valid_branch_name(bad).await, "{bad:?}");
        }
        assert!(repo.is_default_branch("main").await && repo.is_default_branch("master").await);
        assert!(!repo.is_default_branch("feature").await);
        repo.create_branch("feature", None).await.unwrap();
        assert_eq!(repo.current_branch().await.as_deref(), Some("feature"));
        assert!(repo.create_branch("feature", None).await.is_err(), "it exists");
        repo.create_branch("from-main", Some("main")).await.unwrap();
        assert_eq!(repo.current_branch().await.as_deref(), Some("from-main"));
    }

    #[tokio::test]
    async fn merge_no_ff_makes_a_merge_commit_and_aborts_on_conflict() {
        let (dir, repo) = committed_repo().await;
        repo.git(&["checkout", "-q", "-b", "clean"]).await.unwrap();
        std::fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        repo.commit("add b", None).await.unwrap();
        repo.git(&["checkout", "-q", "-b", "clash", "main"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "theirs\n").unwrap();
        repo.commit("their a", None).await.unwrap();
        repo.git(&["checkout", "-q", "main"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "ours\n").unwrap();
        repo.commit("our a", None).await.unwrap();

        let MergeOutcome::Conflict { paths } = repo.merge_no_ff("clash", "merge clash").await.unwrap() else {
            panic!("expected a conflict")
        };
        assert_eq!(paths, vec!["a.txt"]);
        assert!(repo.rev_parse("MERGE_HEAD").await.is_err(), "the merge was aborted");
        assert!(repo.is_clean().await.unwrap());
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "ours\n");

        let MergeOutcome::Merged { commit } = repo.merge_no_ff("clean", "merge clean").await.unwrap() else { panic!("expected a merge") };
        assert_eq!(repo.git(&["rev-list", "--parents", "-n", "1", &commit]).await.unwrap().split_whitespace().count(), 3, "two parents");
        assert_eq!(repo.git(&["log", "-1", "--format=%s"]).await.unwrap(), "merge clean");
        assert_eq!(repo.merge_no_ff("clean", "again").await.unwrap(), MergeOutcome::AlreadyUpToDate);
        assert!(repo.merge_no_ff("does-not-exist", "x").await.is_err());
    }

    #[tokio::test]
    async fn fast_forward_branch_moves_refs_without_a_merge_commit_and_refuses_stale_or_checked_out() {
        let (dir, repo) = committed_repo().await;
        let base = repo.rev_parse("main").await.unwrap();
        repo.git(&["checkout", "-q", "-b", "task"]).await.unwrap();
        std::fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        repo.commit("add b", None).await.unwrap();
        let task = repo.rev_parse("task").await.unwrap();
        repo.git(&["checkout", "-q", "main"]).await.unwrap();
        repo.git(&["branch", "landing", "main"]).await.unwrap();

        // Range preview lists the commit that would land.
        let (commits, count) = repo.range_commits(&base, &task, 20).await.unwrap();
        assert_eq!(count, 1);
        assert_eq!(commits, vec![(task.clone(), "add b".to_string())]);

        // Not checked out: the ref moves, no merge commit.
        let head = repo.fast_forward_branch("landing", &base, &task, Some(dir.path())).await.unwrap();
        assert_eq!(head, task);
        assert_eq!(repo.rev_parse("landing").await.unwrap(), task);
        assert_eq!(repo.git(&["rev-list", "--parents", "-n", "1", "landing"]).await.unwrap().split_whitespace().count(), 2, "one parent");

        // Stale expected head refuses and changes nothing.
        assert!(repo.fast_forward_branch("landing", &base, &task, Some(dir.path())).await.is_err());
        assert_eq!(repo.rev_parse("landing").await.unwrap(), task);

        // Checked out in the allowed checkout: files move with the ref.
        let head = repo.fast_forward_branch("main", &base, &task, Some(dir.path())).await.unwrap();
        assert_eq!(head, task);
        assert_eq!(std::fs::read_to_string(dir.path().join("b.txt")).unwrap(), "b\n");

        // Diverged target refuses.
        repo.git(&["checkout", "-q", "-b", "other", &base]).await.unwrap();
        std::fs::write(dir.path().join("c.txt"), "c\n").unwrap();
        repo.commit("add c", None).await.unwrap();
        let other = repo.rev_parse("other").await.unwrap();
        repo.git(&["checkout", "-q", "main"]).await.unwrap();
        assert!(repo.fast_forward_branch("other", &other, &task, Some(dir.path())).await.is_err());
        assert_eq!(repo.rev_parse("other").await.unwrap(), other);

        // Checked out in another worktree refuses, even when a fast-forward
        // would be possible from its tip.
        repo.git(&["branch", "held", &base]).await.unwrap();
        let held_dir = dir.path().join("held-wt");
        repo.worktree_add_existing(&held_dir, "held").await.unwrap();
        assert!(repo.fast_forward_branch("held", &base, &task, Some(dir.path())).await.is_err());
        assert_eq!(repo.rev_parse("held").await.unwrap(), base);
        assert!(repo.checked_out_branches().await.unwrap().iter().any(|(_, branch)| branch == "held"));
    }

    #[tokio::test]
    async fn push_sets_the_upstream_and_counts_commits_ahead() {
        let remote = tempfile::tempdir().unwrap();
        let bare = Repo::new(remote.path());
        bare.git(&["init", "-q", "--bare"]).await.unwrap();
        let (dir, repo) = committed_repo().await;
        assert_eq!(repo.push_remote("main").await, None, "no remote yet");
        repo.git(&["remote", "add", "origin", &remote.path().to_string_lossy()]).await.unwrap();
        assert_eq!(repo.push_remote("main").await.as_deref(), Some("origin"));
        assert_eq!(repo.commits_ahead("main", "origin").await.unwrap(), 1);
        assert_eq!(repo.upstream("main").await, None);
        repo.push_upstream("origin", "main").await.unwrap();
        assert_eq!(repo.upstream("main").await.as_deref(), Some("origin/main"));
        assert_eq!(repo.commits_ahead("main", "origin").await.unwrap(), 0);
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        repo.commit("more", None).await.unwrap();
        assert_eq!(repo.ahead_behind("main").await, Some((1, 0)));
        assert_eq!(repo.commits_ahead("main", "origin").await.unwrap(), 1);
        // A diverged push is rejected, never forced.
        repo.git(&["reset", "-q", "--hard", "HEAD~1"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "diverged\n").unwrap();
        repo.commit("diverge", None).await.unwrap();
        repo.push_upstream("origin", "main").await.unwrap();
        repo.git(&["reset", "-q", "--hard", "HEAD~1"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "other\n").unwrap();
        repo.commit("other", None).await.unwrap();
        assert!(repo.push_upstream("origin", "main").await.is_err());
    }
}

#[cfg(test)]
mod review_adversarial {
    use super::*;

    async fn git(dir: &Path, args: &[&str]) -> String {
        let out = tokio::process::Command::new("git").current_dir(dir).args(args).output().await.unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A thread whose cwd is a subfolder of the repository: the kept snapshot
    /// index never refreshes entries outside the subfolder.
    #[tokio::test]
    async fn subfolder_cwd_snapshot_keeps_stale_outside_entries_and_restore_writes_them_back() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]).await;
        git(root, &["config", "user.email", "t@t"]).await;
        git(root, &["config", "user.name", "t"]).await;
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("outside.txt"), "v1\n").unwrap();
        std::fs::write(root.join("sub/in.txt"), "a\n").unwrap();
        git(root, &["add", "."]).await;
        git(root, &["commit", "-q", "-m", "init"]).await;

        let repo = Repo::new(root.join("sub").to_string_lossy().as_ref());
        let _first = repo.snapshot("first").await.unwrap();
        // The user commits a change outside the thread's folder.
        std::fs::write(root.join("outside.txt"), "v2\n").unwrap();
        git(root, &["commit", "-q", "-am", "outside v2"]).await;
        let second = repo.snapshot("second").await.unwrap();
        let shown = git(root, &["show", &format!("{second}:outside.txt")]).await;
        eprintln!("second snapshot outside.txt = {shown:?} (working tree and HEAD are v2)");
        std::fs::write(root.join("sub/in.txt"), "b\n").unwrap();
        repo.restore(&second).await.unwrap();
        let after = std::fs::read_to_string(root.join("outside.txt")).unwrap();
        eprintln!("outside.txt after restoring the second snapshot = {after:?}");
        assert_eq!((shown.as_str(), after.as_str()), ("v2", "v2\n"), "restore must not write back stale content outside the folder");
    }

    /// A tracked file that matches .gitignore is deleted from disk (deletion not staged).
    #[tokio::test]
    async fn deleting_a_tracked_ignored_file_breaks_later_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]).await;
        git(root, &["config", "user.email", "t@t"]).await;
        git(root, &["config", "user.name", "t"]).await;
        std::fs::write(root.join(".gitignore"), "*.local\n").unwrap();
        std::fs::write(root.join("config.local"), "x\n").unwrap();
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        git(root, &["add", ".gitignore", "a.txt"]).await;
        git(root, &["add", "-f", "config.local"]).await;
        git(root, &["commit", "-q", "-m", "init"]).await;
        let repo = Repo::new(root.to_string_lossy().as_ref());
        repo.snapshot("first").await.unwrap();
        std::fs::remove_file(root.join("config.local")).unwrap();
        let second = repo.snapshot("second").await;
        eprintln!("second: {second:?}");
        let third = repo.snapshot("third").await;
        eprintln!("third: {third:?}");
        assert!(second.is_ok() && third.is_ok());
    }
}

#[cfg(test)]
mod group_tests {
    use super::*;

    async fn init_repo() -> (tempfile::TempDir, Repo) {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repo::new(dir.path());
        repo.git(&["init", "-q"]).await.unwrap();
        repo.git(&["config", "core.autocrlf", "false"]).await.unwrap();
        repo.git(&["config", "user.email", "t@t"]).await.unwrap();
        repo.git(&["config", "user.name", "t"]).await.unwrap();
        (dir, repo)
    }

    /// A group folder that is itself a repository, with a nested member
    /// repository: snapshots, restores and status of the folder leave the
    /// member alone.
    #[tokio::test]
    async fn excluded_nested_repository_is_never_snapshotted_or_restored() {
        let (dir, outer) = init_repo().await;
        let root = dir.path();
        std::fs::write(root.join("README.md"), "outer\n").unwrap();
        outer.git(&["add", "."]).await.unwrap();
        outer.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let api = root.join("api");
        std::fs::create_dir(&api).unwrap();
        let inner = Repo::new(&api);
        inner.git(&["init", "-q"]).await.unwrap();
        std::fs::write(api.join("x.rs"), "fn x() {}\n").unwrap();
        let exclude = vec!["api".to_string()];

        assert_eq!(outer.status_porcelain(&exclude).await.unwrap(), Vec::<String>::new());
        assert_eq!(outer.status_porcelain(&[]).await.unwrap(), ["?? api/"]);
        let before = outer.snapshot_excluding("before", &exclude).await.unwrap();
        std::fs::write(root.join("README.md"), "outer two\n").unwrap();
        std::fs::write(root.join("notes.txt"), "new\n").unwrap();
        std::fs::write(api.join("x.rs"), "fn x() { 1 }\n").unwrap();
        let after = outer.snapshot_excluding("after", &exclude).await.unwrap();
        let diff = outer.diff(&before, &after).await.unwrap();
        let paths: Vec<_> = diff.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["README.md", "notes.txt"], "the nested repository stays out of the folder's snapshots");

        outer.restore_excluding(&before, &exclude).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "outer\n");
        assert!(!root.join("notes.txt").exists());
        assert_eq!(std::fs::read_to_string(api.join("x.rs")).unwrap(), "fn x() { 1 }\n", "restore leaves the member alone");
        assert!(api.join(".git").exists());
    }

    /// An empty commit is a valid starting point: its worktree is created,
    /// the first checkpoint snapshot succeeds, and restoring through
    /// pathspecs (the group-folder form) completes instead of failing on a
    /// pathspec that matches nothing, while still cleaning untracked files
    /// outside the excluded member.
    #[tokio::test]
    async fn empty_commit_worktree_snapshots_and_restores() {
        let (dir, repo) = init_repo().await;
        repo.git(&["commit", "-q", "--allow-empty", "-m", "empty"]).await.unwrap();
        let head = repo.head().await.unwrap();
        let wt = dir.path().join("wt");
        repo.worktree_add(&wt, "koko/empty", None).await.unwrap();
        let tree = Repo::new(&wt);
        tree.snapshot("first").await.unwrap();
        std::fs::create_dir(wt.join("api")).unwrap();
        std::fs::write(wt.join("api/x.rs"), "fn x() {}\n").unwrap();
        std::fs::write(wt.join("notes.txt"), "new\n").unwrap();
        let exclude = vec!["api".to_string()];
        tree.snapshot_excluding("first", &exclude).await.unwrap();
        tree.restore_excluding(&head, &exclude).await.unwrap();
        assert!(!wt.join("notes.txt").exists(), "untracked files outside the member are cleaned");
        assert_eq!(std::fs::read_to_string(wt.join("api/x.rs")).unwrap(), "fn x() {}\n", "the member is left alone");
        tree.restore(&head).await.unwrap();
    }

    /// A sparse checkout that excludes every tracked path: the worktree is
    /// created empty, the first checkpoint snapshot succeeds and keeps the
    /// excluded file's content plus new untracked work, the user's index
    /// stays sparse, and restoring completes without checking the excluded
    /// file out.
    #[tokio::test]
    async fn sparse_only_worktree_snapshots_and_restores() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        repo.git(&["config", "core.sparseCheckout", "true"]).await.unwrap();
        std::fs::write(dir.path().join(".git/info/sparse-checkout"), "/*\n!/*\n").unwrap();
        repo.git(&["read-tree", "-mu", "HEAD"]).await.unwrap();
        let head = repo.head().await.unwrap();
        let wt = dir.path().join("wt");
        repo.worktree_add(&wt, "koko/sparse", None).await.unwrap();
        assert!(!wt.join("a.txt").exists(), "the sparse scope holds no file");
        let tree = Repo::new(&wt);
        assert_eq!(tree.git(&["ls-files", "-t"]).await.unwrap(), "S a.txt");

        std::fs::write(wt.join("new.txt"), "new\n").unwrap();
        let snapshot = tree.snapshot("first").await.unwrap();
        let paths = tree.git(&["ls-tree", "-r", "--name-only", &snapshot]).await.unwrap();
        assert_eq!(paths.lines().collect::<Vec<_>>(), ["a.txt", "new.txt"], "the snapshot keeps the excluded file and the new work");
        assert_eq!(tree.git(&["ls-files", "-t"]).await.unwrap(), "S a.txt", "the user's index stays sparse");
        tree.snapshot_excluding("first", &["api".to_string()]).await.unwrap();

        tree.restore_excluding(&head, &["api".to_string()]).await.unwrap();
        assert!(!wt.join("new.txt").exists(), "untracked work is cleaned");
        assert!(!wt.join("a.txt").exists(), "the excluded file stays out of the checkout");
        assert_eq!(tree.git(&["ls-files", "-t"]).await.unwrap(), "S a.txt");
        tree.restore(&head).await.unwrap();
        assert!(!wt.join("a.txt").exists());
    }

    /// A fresh repository with no commit yet is the emptiest starting
    /// point: its worktree is created orphaned on the new branch, the
    /// first checkpoint snapshot succeeds, and restoring that snapshot
    /// through pathspecs completes. Cancelling creation leaves no branch
    /// behind, because an orphan branch has no ref until its first commit.
    #[tokio::test]
    async fn unborn_head_worktree_snapshots_and_restores() {
        let (dir, repo) = init_repo().await;
        let wt = dir.path().join("wt");
        repo.worktree_add(&wt, "koko/unborn", None).await.unwrap();
        let tree = Repo::new(&wt);
        assert_eq!(tree.current_branch().await.as_deref(), Some("koko/unborn"));
        let snapshot = tree.snapshot("first").await.unwrap();
        std::fs::create_dir(wt.join("api")).unwrap();
        std::fs::write(wt.join("api/x.rs"), "fn x() {}\n").unwrap();
        std::fs::write(wt.join("notes.txt"), "new\n").unwrap();
        tree.restore_excluding(&snapshot, &["api".to_string()]).await.unwrap();
        assert!(!wt.join("notes.txt").exists(), "untracked files outside the member are cleaned");
        assert_eq!(std::fs::read_to_string(wt.join("api/x.rs")).unwrap(), "fn x() {}\n", "the member is left alone");

        let cancelled = dir.path().join("cancelled");
        repo.worktree_add(&cancelled, "koko/cancelled", None).await.unwrap();
        repo.worktree_remove(&cancelled, true).await.unwrap();
        assert!(repo.rev_parse("refs/heads/koko/cancelled").await.is_err(), "no branch ref survives a cancelled creation");
    }

    /// Partial sparse checkout: an untracked file outside the sparse scope
    /// still snapshots, alongside in-scope changes and the excluded file.
    #[tokio::test]
    async fn sparse_partial_snapshot_captures_work_outside_the_scope() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/in.txt"), "in\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        repo.git(&["config", "core.sparseCheckout", "true"]).await.unwrap();
        std::fs::write(dir.path().join(".git/info/sparse-checkout"), "/sub/\n").unwrap();
        repo.git(&["read-tree", "-mu", "HEAD"]).await.unwrap();
        std::fs::write(dir.path().join("sub/in.txt"), "changed\n").unwrap();
        std::fs::write(dir.path().join("root-new.txt"), "new\n").unwrap();
        let snapshot = repo.snapshot("first").await.unwrap();
        let paths = repo.git(&["ls-tree", "-r", "--name-only", &snapshot]).await.unwrap();
        assert_eq!(paths.lines().collect::<Vec<_>>(), ["a.txt", "root-new.txt", "sub/in.txt"]);
    }

    #[tokio::test]
    async fn interrupted_add_preserves_user_locks_and_other_branches() {
        let (dir, repo) = init_repo().await;
        repo.git(&["commit", "--allow-empty", "-qm", "init"]).await.unwrap();
        let wt = dir.path().join("locked tree");
        let path = wt.to_str().unwrap();
        repo.worktree_add(&wt, "keep", None).await.unwrap();
        for (reason, branch) in [("user lock", "keep"), ("initializing", "different")] {
            repo.git(&["worktree", "lock", "--reason", reason, path]).await.unwrap();
            repo.unlock_interrupted_add(&wt, branch).await;
            let list = repo.git(&["worktree", "list", "--porcelain", "-z"]).await.unwrap();
            assert!(list.split('\0').any(|field| field == format!("locked {reason}")));
            repo.git(&["worktree", "unlock", path]).await.unwrap();
        }
    }

    /// A checkout that hangs (here a smudge filter that sleeps, with a
    /// child of its own, the way a stuck fetch helper or filter would) is
    /// stopped at the limit with a clear retryable failure, leaves no
    /// orphan processes, and the same creation succeeds on retry once the
    /// hang is gone: the queue behind it is freed, not held forever.
    #[tokio::test]
    async fn hung_worktree_checkout_times_out_kills_the_tree_and_retry_succeeds() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join(".gitattributes"), "a.txt filter=hang\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let pid_file = dir.path().join("filter-child.pid");
        // The filter arrives through the environment, as a user's configured
        // filter would through config: checkout runs it and waits on it.
        let hanging = Repo::new(dir.path()).with_env([
            ("KOKO_FILTER_PID".to_string(), pid_file.to_string_lossy().replace('\\', "/")),
            ("GIT_CONFIG_COUNT".to_string(), "2".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "filter.hang.smudge".to_string()),
            ("GIT_CONFIG_VALUE_0".to_string(), "sleep 60 & echo $! > \"$KOKO_FILTER_PID\"; wait; cat".to_string()),
            ("GIT_CONFIG_KEY_1".to_string(), "filter.hang.required".to_string()),
            ("GIT_CONFIG_VALUE_1".to_string(), "true".to_string()),
        ]);
        let wt = dir.path().join("wt");
        let started = std::time::Instant::now();
        let error = hanging.worktree_add_within(&wt, "koko/hung", None, std::time::Duration::from_secs(5)).await.unwrap_err();
        assert!(started.elapsed() < std::time::Duration::from_secs(30), "the limit freed creation promptly: {:?}", started.elapsed());
        assert!(error.to_string().contains("checkout timed out"), "{error}");
        assert!(error.to_string().contains("Try again"), "{error}");
        // No orphan filter child remains. A zombie counts as stopped: it
        // runs nothing and only waits for its new parent to reap it.
        #[cfg(unix)]
        {
            // The filter shell writes this as it starts; give a loaded
            // runner a moment to flush it before reading.
            let write_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !pid_file.exists() && std::time::Instant::now() < write_deadline {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let child: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                // SAFETY: signal 0 only probes whether the process exists.
                let exists = unsafe { libc::kill(child, 0) == 0 };
                let zombie = std::fs::read_to_string(format!("/proc/{child}/stat"))
                    .map(|stat| stat.rsplit(") ").next().is_some_and(|rest| rest.starts_with('Z')))
                    .unwrap_or(false);
                if !exists || zombie {
                    break;
                }
                assert!(std::time::Instant::now() < deadline, "filter child {child} outlived the checkout timeout");
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        // Retry, as creation does after cleaning up what the failed attempt
        // made: the same branch and folder now check out normally.
        let _ = repo.worktree_remove(&wt, true).await;
        let _ = std::fs::remove_dir_all(&wt);
        let _ = repo.worktree_forget_missing(&wt).await;
        let _ = repo.delete_branch("koko/hung", true).await;
        repo.worktree_add(&wt, "koko/hung", None).await.unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "one\n");
    }

    /// A checkout whose transfer stalls (here a smudge filter reporting
    /// curl's low-speed abort on its first run, the way a dead socket
    /// surfaces during a partial-clone fetch) retries once and succeeds,
    /// recreating the branch git left behind; the environment-scoped
    /// low-speed config must not clobber the filter config already in
    /// effect, or the first attempt would never stall. A checkout that
    /// stalls again on the retry surfaces git's error after exactly two
    /// attempts, so creation fails visibly and frees its queue.
    #[tokio::test]
    async fn stalled_worktree_checkout_retries_once_without_the_low_speed_limit() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join(".gitattributes"), "a.txt filter=stall\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let marker = dir.path().join("stall-attempts");
        let stalling = |script: &str| {
            Repo::new(dir.path()).with_env([
                ("KOKO_STALL_MARKER".to_string(), marker.to_string_lossy().replace('\\', "/")),
                ("GIT_CONFIG_COUNT".to_string(), "2".to_string()),
                ("GIT_CONFIG_KEY_0".to_string(), "filter.stall.smudge".to_string()),
                ("GIT_CONFIG_VALUE_0".to_string(), script.to_string()),
                ("GIT_CONFIG_KEY_1".to_string(), "filter.stall.required".to_string()),
                ("GIT_CONFIG_VALUE_1".to_string(), "true".to_string()),
            ])
        };
        let stall_once = "echo attempt >> \"$KOKO_STALL_MARKER\"; \
            if [ \"$(wc -l < \"$KOKO_STALL_MARKER\")\" -lt 2 ]; then \
            echo 'fatal: Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds' >&2; exit 1; fi; cat";
        let wt = dir.path().join("wt");
        stalling(stall_once).worktree_add(&wt, "koko/stall", None).await.unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "one\n");
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2, "one stalled attempt, one retry");

        std::fs::remove_file(&marker).unwrap();
        let stall_always = "echo attempt >> \"$KOKO_STALL_MARKER\"; \
            echo 'fatal: Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds' >&2; exit 1";
        let error = stalling(stall_always).worktree_add(&dir.path().join("wt2"), "koko/stall-again", None).await.unwrap_err();
        assert!(error.to_string().contains("Operation too slow"), "{error}");
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2, "the retry is capped at one");
    }

    /// Only the exact registration race reads as retryable: a half-written
    /// sibling `commondir`, or its `HEAD` as a bad object, with no other
    /// output. Anything else is a real failure and keeps its own error.
    #[test]
    fn only_the_registration_race_reads_as_retryable() {
        // Worktree creation beside a sibling being registered.
        assert!(is_worktree_registration_race(
            "git worktree add --no-track -b koko/x /tmp/wt HEAD failed: Preparing worktree (new branch 'koko/x')\n\
             fatal: failed to read .git/worktrees/wt5/commondir: Success"
        ));
        assert!(is_worktree_registration_race("fatal: failed to read /repo/.git/worktrees/wt5/commondir: Success"));
        // Fetch beside the same registration, both shapes git reports.
        assert!(is_worktree_registration_race(
            "git fetch --all --prune --quiet failed: fatal: failed to read .git/worktrees/wt5/commondir: Success\n\
             error: /tmp/origin.git did not send all necessary objects"
        ));
        assert!(is_worktree_registration_race(
            "fatal: bad object worktrees/wt9/HEAD\nerror: https://example.invalid/repo.git did not send all necessary objects"
        ));
        // Genuine failures, and race words with anything else around them.
        assert!(!is_worktree_registration_race("Preparing worktree (new branch 'koko/x')\nfatal: a branch named 'koko/x' already exists"));
        assert!(!is_worktree_registration_race("fatal: failed to read .git/worktrees/wt5/commondir: Permission denied"));
        assert!(!is_worktree_registration_race("fatal: failed to read .git/config: Success"));
        assert!(!is_worktree_registration_race("fatal: bad object HEAD"));
        assert!(!is_worktree_registration_race("fatal: bad object worktrees/wt9/index"));
        assert!(!is_worktree_registration_race(
            "Preparing worktree (new branch 'koko/x')\nUpdating files:  50% (1/2)\nfatal: failed to read .git/worktrees/wt5/commondir: Success"
        ));
        assert!(!is_worktree_registration_race(
            "fatal: failed to read .git/worktrees/wt5/commondir: Success\nfatal: could not read from remote repository"
        ));
        assert!(!is_worktree_registration_race(""));
    }

    /// A sibling worktree caught mid-registration: its folder and
    /// `gitdir` exist, its `commondir` is still empty. The returned
    /// path is the `commondir` to complete registration with.
    fn half_registered_sibling(dir: &Path) -> PathBuf {
        let registration = dir.join(".git/worktrees/half");
        std::fs::create_dir_all(&registration).unwrap();
        std::fs::write(registration.join("gitdir"), dir.join("half/.git").to_string_lossy().as_bytes()).unwrap();
        let commondir = registration.join("commondir");
        std::fs::write(&commondir, "").unwrap();
        commondir
    }

    /// Finish the sibling registration shortly, the way the sibling
    /// creation that was mid-write would.
    fn finish_registration_soon(commondir: PathBuf) {
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let _ = std::fs::write(&commondir, "../..\n");
        });
    }

    /// A worktree start that trips over a sibling being registered
    /// retries once and starts, recreating the branch the failed
    /// attempt left behind. A genuine error still fails at once with
    /// git's own message.
    #[tokio::test]
    async fn worktree_add_retries_once_past_a_registering_sibling() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        finish_registration_soon(half_registered_sibling(dir.path()));
        let wt = dir.path().join("wt");
        repo.worktree_add(&wt, "koko/race", None).await.unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "one\n");

        // The same branch again is a genuine error, not the race.
        let error = repo.worktree_add(&dir.path().join("wt2"), "koko/race", None).await.unwrap_err();
        assert!(error.to_string().contains("already exists"), "{error}");
        assert!(!dir.path().join("wt2").exists());
    }

    /// Ten worktree starts at once in one repository all start.
    #[tokio::test]
    async fn ten_simultaneous_worktree_adds_all_start() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();

        let mut starts = tokio::task::JoinSet::new();
        for index in 0..10 {
            let root = dir.path().to_path_buf();
            starts.spawn(async move {
                Repo::new(&root).worktree_add(&root.join(format!("wt{index}")), &format!("koko/batch-{index}"), None).await
            });
        }
        while let Some(start) = starts.join_next().await {
            start.unwrap().unwrap();
        }
        for index in 0..10 {
            assert_eq!(std::fs::read_to_string(dir.path().join(format!("wt{index}/a.txt"))).unwrap(), "one\n");
        }
    }

    /// A fetch beside a sibling being registered retries once and
    /// completes; a fetch with a genuine error keeps that error.
    #[tokio::test]
    async fn fetch_retries_once_past_a_registering_sibling() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let origin = dir.path().join("origin.git");
        repo.git(&["clone", "-q", "--bare", ".", origin.to_str().unwrap()]).await.unwrap();
        repo.git(&["remote", "add", "origin", origin.to_str().unwrap()]).await.unwrap();
        repo.fetch_all().await.unwrap();

        finish_registration_soon(half_registered_sibling(dir.path()));
        repo.fetch_all().await.unwrap();

        repo.git(&["remote", "set-url", "origin", dir.path().join("gone.git").to_str().unwrap()]).await.unwrap();
        let error = repo.fetch_all().await.unwrap_err();
        assert!(error.to_string().contains("gone.git"), "{error}");
    }

    /// A failing `reference-transaction` hook that records every run:
    /// checkpoint ref writes ignore it, a commit the user asks for still
    /// runs it (and is stopped by it).
    #[tokio::test]
    async fn checkpoint_ref_writes_skip_hooks_but_user_commit_runs_them() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let head = repo.head().await.unwrap();

        let hooks = dir.path().join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        let log = dir.path().join("hook.log");
        let hook = hooks.join("reference-transaction");
        std::fs::write(&hook, "#!/bin/sh\necho \"$1\" >> \"$HOOK_LOG\"\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        repo.git(&["config", "core.hooksPath", &hooks.to_string_lossy()]).await.unwrap();
        let repo = repo.with_env([("HOOK_LOG".to_string(), log.to_string_lossy().into_owned())]);

        // Create, update, and delete a checkpoint ref: all succeed with
        // the failing hook installed, and the hook never runs.
        let checkpoint = checkpoint_ref("thread", "turn", "before");
        repo.update_ref(&checkpoint, &head).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        let snapshot = repo.snapshot("checkpoint").await.unwrap();
        repo.update_ref(&checkpoint, &snapshot).await.unwrap();
        assert_eq!(repo.rev_parse(&checkpoint).await.unwrap(), snapshot);
        repo.delete_ref(&checkpoint).await.unwrap();
        assert!(repo.rev_parse(&checkpoint).await.is_err(), "checkpoint ref deleted");
        assert!(!log.exists(), "checkpoint ref writes ran the hook: {:?}", std::fs::read_to_string(&log));

        // A commit the user asks for still runs the hook, which stops it.
        std::fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        assert!(repo.commit("user change", None).await.is_err(), "failing hook stops the user commit");
        let runs = std::fs::read_to_string(&log).unwrap();
        assert!(runs.contains("preparing"), "user commit ran the hook: {runs:?}");
    }

    /// The low-speed config is appended after config already in effect,
    /// never replacing it, and the retry's zero values come last so they
    /// win over a limit the user configured themselves.
    #[test]
    fn config_env_appends_without_clobbering_existing_entries() {
        let repo = Repo::new("/tmp").with_env([
            ("GIT_CONFIG_COUNT".to_string(), "1".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "http.lowSpeedLimit".to_string()),
            ("GIT_CONFIG_VALUE_0".to_string(), "5".to_string()),
        ]);
        let env = repo.config_env(&[("http.lowSpeedLimit", "0"), ("http.lowSpeedTime", "0")]);
        assert_eq!(
            env,
            [
                ("GIT_CONFIG_COUNT".to_string(), "3".to_string()),
                ("GIT_CONFIG_KEY_0".to_string(), "http.lowSpeedLimit".to_string()),
                ("GIT_CONFIG_VALUE_0".to_string(), "5".to_string()),
                ("GIT_CONFIG_KEY_1".to_string(), "http.lowSpeedLimit".to_string()),
                ("GIT_CONFIG_VALUE_1".to_string(), "0".to_string()),
                ("GIT_CONFIG_KEY_2".to_string(), "http.lowSpeedTime".to_string()),
                ("GIT_CONFIG_VALUE_2".to_string(), "0".to_string()),
            ]
        );
        assert!(is_stall_abort("fatal: unable to access 'https://example.invalid/x': Operation too slow. Less than 1000 bytes/sec"));
        assert!(!is_stall_abort("fatal: could not read from remote repository"));
    }

    #[test]
    fn checkout_progress_parses_git_report_lines() {
        let files = parse_checkout_progress("Updating files:  42% (123/456)\r").unwrap();
        assert_eq!(
            files,
            CheckoutProgress {
                phase: "checking-out",
                percent: 42,
                items_done: 123,
                items_total: 456,
                bytes_done: None,
                bytes_per_sec: None
            }
        );
        let done = parse_checkout_progress("Updating files: 100% (456/456), done.\n").unwrap();
        assert_eq!(done.percent, 100);
        let receiving = parse_checkout_progress("Receiving objects:  42% (123/456), 1.50 MiB | 4.00 MiB/s\r").unwrap();
        assert_eq!(receiving.phase, "fetching");
        assert_eq!(receiving.bytes_done, Some(1_572_864));
        assert_eq!(receiving.bytes_per_sec, Some(4_194_304));
        let remote = parse_checkout_progress("remote: Compressing objects:  10% (5/50)   \r").unwrap();
        assert_eq!((remote.phase, remote.percent, remote.items_done), ("fetching", 10, 5));
        assert!(parse_checkout_progress("Preparing worktree (new branch 'koko/x')\n").is_none());
        assert!(parse_checkout_progress("fatal: could not read from remote repository\n").is_none());
    }

    #[tokio::test]
    async fn worktree_add_forwards_checkout_progress() {
        let (dir, repo) = init_repo().await;
        for index in 0..40 {
            std::fs::write(dir.path().join(format!("file-{index}.txt")), "x".repeat(4096)).unwrap();
        }
        repo.git(&["add", "-A"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "many files"]).await.unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let into = seen.clone();
        let callback: CheckoutProgressCallback = std::sync::Arc::new(move |progress| into.lock().unwrap().push(progress));
        repo.worktree_add_with_progress(&dir.path().join("wt"), "koko/progress", None, callback).await.unwrap();
        let seen = seen.lock().unwrap();
        assert!(
            seen.iter().any(|progress| progress.phase == "checking-out" && progress.items_total == 40),
            "git reported the checkout: {seen:?}"
        );
        assert_eq!(seen.last().map(|progress| progress.percent), Some(100));
    }

    /// Genuine git failures are not masked as an empty scope: a commit git
    /// cannot read, a corrupt index, and a corrupt HEAD all report git's
    /// real error.
    #[tokio::test]
    async fn corrupt_repository_still_reports_the_git_error() {
        let (dir, repo) = init_repo().await;
        repo.git(&["commit", "-q", "--allow-empty", "-m", "empty"]).await.unwrap();
        let error = repo.restore_excluding("0000000000000000000000000000000000000000", &["api".to_string()]).await.unwrap_err();
        assert!(error.to_string().contains("bad object"), "{error}");

        std::fs::write(dir.path().join(".git/index"), "not an index").unwrap();
        assert!(repo.snapshot("first").await.is_err(), "a corrupt index blocks the snapshot");
        std::fs::remove_file(dir.path().join(".git/index")).unwrap();

        let branch = repo.current_branch().await.unwrap();
        std::fs::write(dir.path().join(format!(".git/refs/heads/{branch}")), "0000000000000000000000000000000000000000\n").unwrap();
        let error = repo.worktree_add(&dir.path().join("wt"), "koko/corrupt", None).await.unwrap_err();
        assert!(error.to_string().contains("git worktree add"), "{error}");
    }

    #[tokio::test]
    async fn prefixed_diff_names_files_inside_the_group_folder() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let before = repo.snapshot("before").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::rename(dir.path().join("a.txt"), dir.path().join("b.txt")).unwrap();
        let after = repo.snapshot("after").await.unwrap();
        let diff = repo.diff_prefixed(&before, &after, true, None, Some("services/api")).await.unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].path, "services/api/b.txt");
        assert_eq!(diff.files[0].old_path.as_deref(), Some("services/api/a.txt"));
        assert_eq!(diff.files[0].additions, 1);
        assert!(diff.patch.contains("diff --git a/services/api/a.txt b/services/api/b.txt"), "{}", diff.patch);
        let only = repo.diff_prefixed(&before, &after, false, Some("b.txt"), Some("services/api")).await.unwrap();
        assert_eq!(only.files.len(), 1);
        let plain = repo.diff_prefixed(&before, &after, true, None, Some(".")).await.unwrap();
        assert_eq!(plain.files[0].path, "b.txt");
    }

    #[tokio::test]
    async fn merge_tree_check_finds_conflicts_without_touching_the_tree() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "base\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let main = repo.current_branch().await.unwrap();
        repo.git(&["switch", "-q", "-c", "side"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "side\n").unwrap();
        repo.git(&["commit", "-q", "-am", "side"]).await.unwrap();
        repo.git(&["switch", "-q", "-c", "other", &main]).await.unwrap();
        std::fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "other"]).await.unwrap();
        assert_eq!(repo.merge_tree_check("other", "side").await.unwrap(), MergeCheck::Clean);
        repo.git(&["switch", "-q", &main]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "main\n").unwrap();
        repo.git(&["commit", "-q", "-am", "main"]).await.unwrap();
        assert_eq!(repo.merge_tree_check("HEAD", "side").await.unwrap(), MergeCheck::Conflicts(vec!["a.txt".into()]));
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "main\n");
    }

    #[tokio::test]
    async fn log_range_lists_paths_with_renames_and_deletes() {
        let (dir, repo) = init_repo().await;
        let w = |name: &str, body: &str| std::fs::write(dir.path().join(name), body).unwrap();
        w("keep.txt", "k\n");
        w("gone.txt", "g\n");
        w("old.txt", "a long enough body to be detected as a rename\nsecond line\nthird line\n");
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let base = repo.rev_parse("HEAD").await.unwrap();

        std::fs::remove_file(dir.path().join("gone.txt")).unwrap();
        repo.git(&["add", "-A"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "Remove gone"]).await.unwrap();
        repo.git(&["mv", "old.txt", "new.txt"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "Rename old"]).await.unwrap();
        w("keep.txt", "k\nmore\n");
        w("added.txt", "x\n");
        repo.git(&["add", "-A"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "Modify and add"]).await.unwrap();

        let log = repo.log_range(&base, "HEAD", 10).await.unwrap();
        let subjects: Vec<_> = log.iter().map(|c| c.entry.subject.as_str()).collect();
        assert_eq!(subjects, ["Modify and add", "Rename old", "Remove gone"]);
        assert_eq!(log[2].files, [PathChange { status: FileStatus::Deleted, path: "gone.txt".into(), old_path: None }]);
        assert_eq!(log[1].files, [PathChange { status: FileStatus::Renamed, path: "new.txt".into(), old_path: Some("old.txt".into()) }]);
        assert!(log[0].files.iter().any(|f| f.status == FileStatus::Modified && f.path == "keep.txt"));
        assert!(log[0].files.iter().any(|f| f.status == FileStatus::Added && f.path == "added.txt"));
        assert_eq!(log[0].entry.author, "t");

        assert_eq!(repo.log_range(&base, "HEAD", 2).await.unwrap().len(), 2);
        assert!(repo.log_range("HEAD", "HEAD", 5).await.unwrap().is_empty());

        let changes = repo.changed_paths(&base, "HEAD").await.unwrap();
        assert!(changes.iter().any(|c| c.status == FileStatus::Deleted && c.path == "gone.txt"));
        assert!(changes.iter().any(|c| c.status == FileStatus::Renamed && c.old_path.as_deref() == Some("old.txt")));
    }

    #[tokio::test]
    async fn non_ascii_paths_are_not_c_quoted_in_diff_and_status() {
        let (dir, repo) = init_repo().await;
        let name = "café-日本.txt";
        std::fs::write(dir.path().join(name), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "init"]).await.unwrap();
        let base = repo.rev_parse("HEAD").await.unwrap();
        std::fs::write(dir.path().join(name), "one\ntwo\n").unwrap();

        assert_eq!(repo.status_porcelain(&[]).await.unwrap(), [format!(" M {name}")]);
        let working = repo.diff_uncommitted(false, None, MAX_PATCH_BYTES).await.unwrap();
        assert_eq!(working.files.len(), 1);
        assert_eq!(working.files[0].path, name);
        assert_eq!(working.files[0].additions, 1);
        assert!(working.patch.contains(name), "{}", working.patch);

        repo.git(&["add", "-A"]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "Edit café"]).await.unwrap();
        let diff = repo.diff(&base, "HEAD").await.unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].path, name);
        assert_eq!(diff.files[0].additions, 1);
        assert!(diff.patch.contains(name), "{}", diff.patch);
        assert_eq!(repo.changed_paths(&base, "HEAD").await.unwrap()[0].path, name);
        assert_eq!(repo.log_range(&base, "HEAD", 5).await.unwrap()[0].files[0].path, name);
    }

    #[tokio::test]
    async fn log_range_after_history_rewrite_is_detectable() {
        let (dir, repo) = init_repo().await;
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", "first"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        repo.git(&["commit", "-q", "-am", "second"]).await.unwrap();
        let old_head = repo.rev_parse("HEAD").await.unwrap();

        // Rewrite: replace the second commit with a different one.
        repo.git(&["reset", "-q", "--hard", "HEAD~1"]).await.unwrap();
        std::fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        repo.git(&["commit", "-q", "-am", "second again"]).await.unwrap();

        assert!(!repo.is_ancestor(&old_head, "HEAD").await.unwrap());
        let recent = repo.log_range("HEAD~1", "HEAD", 5).await.unwrap();
        assert_eq!(recent.len(), 1);
        // An empty `from` lists `to`'s own history: the fallback for a rewrite.
        let tail = repo.log_range("", "HEAD", 5).await.unwrap();
        assert_eq!(tail.iter().map(|c| c.entry.subject.as_str()).collect::<Vec<_>>(), ["second again", "first"]);
        assert_eq!(repo.count_range("", "HEAD").await.unwrap(), 2);
        assert_eq!(repo.count_range("HEAD~1", "HEAD").await.unwrap(), 1);
    }
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn the_verbatim_prefix_is_dropped_from_drive_and_unc_paths_only() {
        let plain = |text: &str| simplify_path(Path::new(text)).to_string_lossy().into_owned();
        assert_eq!(plain(r"\\?\D:\koko\repo"), r"D:\koko\repo");
        assert_eq!(plain(r"\\?\UNC\box\share\repo"), r"\\box\share\repo");
        assert_eq!(plain(r"\\?\Volume{1234}\repo"), r"\\?\Volume{1234}\repo");
        assert_eq!(plain(r"D:\koko\repo"), r"D:\koko\repo");
        assert_eq!(plain("/Users/me/repo"), "/Users/me/repo");
    }

    #[test]
    fn git_s_ownership_refusal_becomes_a_message_with_the_command_to_run() {
        let stderr = "fatal: detected dubious ownership in repository at 'D:/koko/repo'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory D:/koko/repo\n";
        let message = dubious_ownership(stderr, Path::new(r"\\?\D:\koko\repo")).unwrap();
        assert_eq!(
            message,
            "Git refuses this folder because another user owns it. Run: git config --global --add safe.directory D:/koko/repo"
        );
        let unnamed = dubious_ownership("fatal: detected dubious ownership", Path::new(r"\\?\D:\x")).unwrap();
        assert!(unnamed.ends_with("safe.directory D:/x"), "{unnamed}");
        assert_eq!(dubious_ownership("fatal: not a git repository", Path::new("/x")), None);
    }
}
