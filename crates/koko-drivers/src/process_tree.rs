use koko_protocol::process::NoWindow;
use std::process::Stdio;
use std::time::Duration;

/// How long a stopped provider gets to exit before it is killed. Claude Code
/// and Codex rotate OAuth refresh tokens: the server retires the old token as
/// soon as it answers, so a process killed before it saves the new one leaves
/// a dead token on disk and signs the user out. Claude Code's own shutdown
/// waits up to 2 s for a refresh in flight.
pub(crate) const TERMINATE_GRACE: Duration = Duration::from_secs(5);

/// Own only the isolated process group/tree created for this spawn. Dropping
/// it asks the group to exit and kills what remains after `TERMINATE_GRACE`.
/// On Unix, the caller must spawn the child with `process_group(0)`.
///
/// On Windows the tree is a job object that the root joins right after spawn.
/// Its descendants inherit the job, so the forced stop reaches them even when
/// the root has already exited: a `.cmd`, `node` or bun launcher that quit,
/// or a root that tokio's `kill_on_drop` killed first. Windows keeps no parent
/// links past a dead process, so `taskkill /T` alone cannot find them.
pub struct ProcessTree {
    pid: u32,
    #[cfg(windows)]
    job: Option<job::Job>,
    /// A guard process for a server tree; see [`ProcessTree::server`].
    guard: Option<std::process::Child>,
}

impl ProcessTree {
    /// Own the tree of `pid`, a process the caller just spawned and still
    /// holds, so its id cannot have been recycled.
    pub fn new(pid: u32) -> Self {
        Self {
            pid,
            #[cfg(windows)]
            job: job::Job::adopt(pid),
            guard: None,
        }
    }

    /// Own an interactive sign-in. On Windows its descendants are not put in
    /// a job: a login can start the user's browser as its child, and the job
    /// would kill that browser at the forced stop. Only the root's live tree
    /// is stopped, as before jobs. On Unix this is the same as [`Self::new`].
    pub fn interactive(pid: u32) -> Self {
        Self {
            pid,
            #[cfg(windows)]
            job: None,
            guard: None,
        }
    }

    /// Own a provider server: a long-lived process with no stdin, so nothing
    /// tells it when this process ends. A provider with a stdin pipe stops
    /// when the pipe closes, even on a force kill; a server would keep
    /// running its agents with no window left to stop them.
    ///
    /// A small guard process (this binary in its `provider-guard` mode) holds
    /// the other end of a pipe this tree keeps open. The pipe closing is the
    /// one signal a force kill cannot suppress: the guard then stops the
    /// tree the same way dropping this tree does, with the same grace before
    /// the final kill, so a planned stop and a vanished daemon give a server
    /// mid-write the same chance to finish. On Windows the guard also holds
    /// a duplicate of the job handle, so it reaches descendants whose root
    /// already exited. If the guard cannot start, the server still runs and
    /// only this protection is missing.
    pub fn server(pid: u32) -> Self {
        let mut tree = Self::new(pid);
        tree.guard = spawn_guard(&tree);
        tree
    }

    /// Tell the guard the tree is already stopped, so it must not act on a
    /// process id that may since have been recycled, and reap it.
    fn disarm_guard(&mut self) {
        if let Some(mut guard) = self.guard.take() {
            if let Some(mut stdin) = guard.stdin.take() {
                use std::io::Write;
                let _ = stdin.write_all(b"done\n");
            }
            let _ = guard.kill();
            let _ = guard.wait();
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Ask every process in the group to exit. Windows has no such signal for
    /// console processes; there, closing stdin is the graceful stop, and a
    /// process that keeps running is killed when the grace runs out.
    pub(crate) fn terminate(&self) {
        #[cfg(unix)]
        signal_group(self.pid, "-TERM");
    }

    /// Send Ctrl+C (SIGINT) to every process in the group, the way a terminal
    /// does, so a CLI can wind down its own turn. Windows has no such signal
    /// for a detached console process, so it reports `false` and the caller
    /// goes straight to `terminate` and the forced stop.
    pub(crate) fn interrupt(&self) -> bool {
        #[cfg(unix)]
        {
            signal_group(self.pid, "-INT")
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    /// Whether anything in the tree still runs. Only meaningful once the
    /// root has been reaped: a zombie root still answers for its group.
    pub(crate) fn alive(&self) -> bool {
        Reaper {
            pid: self.pid,
            #[cfg(windows)]
            job: None,
        }
        .alive()
            || self.job_alive()
    }

    #[cfg(windows)]
    fn job_alive(&self) -> bool {
        self.job.as_ref().is_some_and(|job| job.has_processes())
    }

    #[cfg(not(windows))]
    fn job_alive(&self) -> bool {
        false
    }

    /// After the root has exited and been reaped, wait until its descendants
    /// are gone too, killing what outlives `grace`. Returns whether the whole
    /// tree is proven stopped; `false` means descendants may still run, and
    /// callers must not report a full stop. On Windows without a job there is
    /// no way to find a dead root's descendants, so that also returns `false`
    /// unless the root itself is somehow still the only process.
    pub(crate) async fn wait_descendants_stopped(mut self, grace: Duration) -> bool {
        #[cfg(windows)]
        if self.job.is_none() {
            // Nothing links a dead root to its descendants here. The drop
            // reaper still tries `taskkill /T` while the root lives; once it
            // is gone a full stop cannot be proven. The guard's fallback
            // needs that same live root, so it has nothing left to protect.
            self.disarm_guard();
            std::mem::forget(self);
            return false;
        }
        let deadline = tokio::time::Instant::now() + grace;
        loop {
            if !self.alive() {
                self.disarm_guard();
                std::mem::forget(self);
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Descendants outlived the grace: kill the group/job and prove it.
        let reaper = self.take_reaper();
        reaper.force_kill();
        self.disarm_guard();
        std::mem::forget(self);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if !reaper.alive() {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Kill the group now, for a process that ignored `terminate`.
    pub fn kill_now(mut self) {
        self.take_reaper().force_kill();
        self.disarm_guard();
        std::mem::forget(self);
    }

    fn take_reaper(&mut self) -> Reaper {
        Reaper {
            pid: self.pid,
            #[cfg(windows)]
            job: self.job.take(),
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        self.terminate();
        let reaper = self.take_reaper();
        // Closing the guard's pipe is its cue to stop the tree with the same
        // grace, which still happens if this process exits before the reaper
        // thread below finishes. The thread also reaps the guard.
        let mut guard = self.guard.take();
        if let Some(guard) = &mut guard {
            drop(guard.stdin.take());
        }
        // Drop cannot wait, so a detached thread finishes the job. It stops
        // polling as soon as the group is gone, so it never signals a
        // recycled id. A Windows job is killed at the deadline whether or not
        // its root is still alive: a launcher's leftovers get the same grace
        // as the root, and never outlive it.
        let _ = std::thread::Builder::new().name("koko-reap".into()).spawn(move || {
            let deadline = std::time::Instant::now() + TERMINATE_GRACE;
            while std::time::Instant::now() < deadline {
                if !reaper.alive() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if reaper.alive() {
                reaper.force_kill();
            }
            if let Some(mut guard) = guard {
                let _ = guard.wait();
            }
        });
    }
}

/// What the reaper thread needs once the `ProcessTree` is gone.
struct Reaper {
    pid: u32,
    #[cfg(windows)]
    job: Option<job::Job>,
}

impl Reaper {
    #[cfg(unix)]
    fn alive(&self) -> bool {
        signal_group(self.pid, "-0")
    }

    #[cfg(unix)]
    fn force_kill(&self) {
        signal_group(self.pid, "-KILL");
    }

    #[cfg(windows)]
    fn alive(&self) -> bool {
        match &self.job {
            Some(job) => job.has_processes(),
            None => root_alive(self.pid),
        }
    }

    #[cfg(windows)]
    fn force_kill(&self) {
        match &self.job {
            Some(job) => job.kill(),
            // Without a job, only a live root still links its descendants.
            None if root_alive(self.pid) => {
                let _ = std::process::Command::new("taskkill")
                    .no_window()
                    .args(["/PID", &self.pid.to_string(), "/T", "/F"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            None => {}
        }
    }
}

/// Start the guard for a server tree and hand it its setup line: the job
/// handle duplicated into it on Windows, `none` elsewhere. The guard then
/// waits on the pipe; see [`run_provider_guard`].
fn spawn_guard(tree: &ProcessTree) -> Option<std::process::Child> {
    use std::io::Write;
    let exe = std::env::current_exe().ok()?;
    let mut command = std::process::Command::new(exe).no_window();
    // In tests this binary is the test harness, which runs the guard as one
    // named test; the daemon and the CLI intercept `provider-guard` instead.
    #[cfg(test)]
    command
        .args(["--exact", "process_tree::guard_tests::provider_guard_entry", "--nocapture"])
        .env("KOKO_TEST_PROVIDER_GUARD_PID", tree.pid.to_string());
    #[cfg(not(test))]
    command.args(["provider-guard", &tree.pid.to_string()]);
    command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    // Its own group, so a signal to the daemon's group cannot kill the
    // guard before it stops the server.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut guard = match command.spawn() {
        Ok(guard) => guard,
        Err(error) => {
            tracing::debug!(pid = tree.pid, %error, "could not start the provider guard");
            return None;
        }
    };
    #[cfg(windows)]
    let setup =
        tree.job.as_ref().and_then(|job| job.duplicate_into(guard.id())).map_or_else(|| "none".to_string(), |handle| handle.to_string());
    #[cfg(not(windows))]
    let setup = "none";
    let written = guard.stdin.as_mut().is_some_and(|stdin| writeln!(stdin, "{setup}").and_then(|()| stdin.flush()).is_ok());
    if !written {
        tracing::debug!(pid = tree.pid, "could not hand the provider guard its setup");
        let _ = guard.kill();
        let _ = guard.wait();
        return None;
    }
    Some(guard)
}

/// The guard process for one server tree, run as `provider-guard <pid>` by
/// the daemon and CLI entry points. It reads a setup line, then waits: end
/// of input means the process that started the server is gone or dropped
/// the tree, so stop the tree; any further input means the tree is already
/// stopped and the guard must not act.
pub fn run_provider_guard(pid: u32) -> i32 {
    use std::io::{BufRead, Read};
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut setup = String::new();
    let job_handle = match input.read_line(&mut setup) {
        Ok(0) | Err(_) => {
            // Gone before setup arrived. The pid alone still names the tree.
            stop_guarded_tree(pid, None);
            return 0;
        }
        Ok(_) => setup.trim().parse::<usize>().ok(),
    };
    let mut rest = [0u8; 1];
    if matches!(input.read(&mut rest), Ok(0) | Err(_)) {
        stop_guarded_tree(pid, job_handle);
    }
    0
}

/// Stop a guarded tree the way dropping its `ProcessTree` does: ask it to
/// exit, give it `TERMINATE_GRACE`, then kill what remains.
fn stop_guarded_tree(pid: u32, job_handle: Option<usize>) {
    #[cfg(unix)]
    {
        let _ = job_handle;
        if signal_group(pid, "-0") {
            signal_group(pid, "-TERM");
            let deadline = std::time::Instant::now() + TERMINATE_GRACE;
            while std::time::Instant::now() < deadline && signal_group(pid, "-0") {
                std::thread::sleep(Duration::from_millis(100));
            }
            if signal_group(pid, "-0") {
                signal_group(pid, "-KILL");
            }
        }
    }
    #[cfg(windows)]
    {
        // SAFETY: the handle was duplicated into this process for the guard
        // and is owned by the `Job` from here.
        let job = job_handle.map(|handle| unsafe { job::Job::from_raw(handle) });
        let reaper = Reaper { pid, job };
        // No signal asks a Windows server to exit and it has no stdin to
        // close, so the grace is simply time to finish a write before the
        // forced stop, as when the tree is dropped.
        let deadline = std::time::Instant::now() + TERMINATE_GRACE;
        while std::time::Instant::now() < deadline && reaper.alive() {
            std::thread::sleep(Duration::from_millis(100));
        }
        if reaper.alive() {
            reaper.force_kill();
        }
    }
}

#[cfg(unix)]
fn signal_group(group: u32, signal: &str) -> bool {
    std::process::Command::new("/bin/kill")
        .no_window()
        .args([signal, "--", &format!("-{group}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(windows)]
fn root_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject};

    // A detached reaper must not launch a tasklist process on every poll.
    // A process handle becomes signaled at exit, even while its PID is retained.
    // SAFETY: the handle is private to this probe and closed once after the wait.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        running
    }
}

/// One job object per provider tree.
///
/// - No `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. The daemon exiting (an update
///   restart, a crash) must not hard-kill a provider that is saving a rotated
///   OAuth token, or an updater halfway through an install. Their stdin
///   closes, which is the graceful stop, as before jobs. A server has no
///   stdin to close, so its guard holds a duplicate of the job handle and
///   kills the job only after the same grace. Only the forced stop of a
///   `ProcessTree`, or its guard after that grace, kills the job.
/// - The root joins just after `spawn` returns; it is not created suspended,
///   because std and tokio give no handle to its main thread to resume. A
///   child the root starts in that window stays outside the job. The window
///   is microseconds, a launcher spends far longer loading its runtime before
///   it spawns anything, and an escaped child is no worse off than before.
/// - A process in another job (the daemon's own, under a terminal or service
///   host) can still join a nested job on Windows 8 and later. If that fails
///   anyway, the tree falls back to `taskkill /T` on the live root.
#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectBasicAccountingInformation,
        QueryInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    pub(super) struct Job(HANDLE);

    // SAFETY: a job handle is a kernel handle; any thread may use or close it,
    // and the job calls used here are safe to make concurrently.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// A new job holding `pid`, or `None` if it cannot be assigned.
        pub(super) fn adopt(pid: u32) -> Option<Self> {
            // SAFETY: plain Win32 calls. Every handle opened here is closed
            // here or owned by the returned `Job`.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    tracing::debug!(pid, error = %std::io::Error::last_os_error(), "could not create a job for the provider");
                    return None;
                }
                let job = Job(handle);
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    tracing::debug!(pid, error = %std::io::Error::last_os_error(), "could not open the provider for its job");
                    return None;
                }
                let assigned = AssignProcessToJobObject(job.0, process) != 0;
                let error = std::io::Error::last_os_error();
                CloseHandle(process);
                if !assigned {
                    tracing::debug!(pid, %error, "could not put the provider in a job");
                    return None;
                }
                Some(job)
            }
        }

        /// Whether any process is still in the job. A failed query counts as
        /// alive, so the tree is still killed at the deadline.
        pub(super) fn has_processes(&self) -> bool {
            // SAFETY: the buffer is a zeroed accounting struct of the size passed.
            unsafe {
                let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                let ok = QueryInformationJobObject(
                    self.0,
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                ) != 0;
                !ok || info.ActiveProcesses > 0
            }
        }

        pub(super) fn kill(&self) {
            // SAFETY: `self.0` is a live job handle.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }

        /// Duplicate this job handle into process `pid`, returning the
        /// handle value there. The guard uses it after this process is gone,
        /// when nothing else links a dead root to its descendants.
        pub(super) fn duplicate_into(&self, pid: u32) -> Option<usize> {
            // SAFETY: plain Win32 calls. The process handle opened here is
            // closed here; the duplicated handle is owned by `pid`.
            unsafe {
                let process = OpenProcess(PROCESS_DUP_HANDLE, 0, pid);
                if process.is_null() {
                    tracing::debug!(pid, error = %std::io::Error::last_os_error(), "could not open the provider guard");
                    return None;
                }
                let mut duplicated: HANDLE = std::ptr::null_mut();
                let ok = DuplicateHandle(GetCurrentProcess(), self.0, process, &raw mut duplicated, 0, 0, DUPLICATE_SAME_ACCESS) != 0;
                let error = std::io::Error::last_os_error();
                CloseHandle(process);
                if !ok || duplicated.is_null() {
                    tracing::debug!(pid, %error, "could not give the provider guard its job");
                    return None;
                }
                Some(duplicated as usize)
            }
        }

        /// Own a job handle duplicated into this process.
        ///
        /// # Safety
        /// `handle` must be a live job handle in this process that nothing
        /// else owns or closes.
        pub(super) unsafe fn from_raw(handle: usize) -> Self {
            Job(handle as HANDLE)
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: the handle is owned and closed once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// A worker must not outlive the session handle or a cancelled startup future.
pub(crate) struct SessionTask(pub tokio::task::JoinHandle<()>);
impl Drop for SessionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Collect a short-lived probe/job without leaving launcher descendants behind
/// when its timeout or caller cancels the future.
pub(crate) async fn output(command: &mut tokio::process::Command) -> std::io::Result<std::process::Output> {
    // `ProcessTree` stops a cancelled command. Tokio's kill-on-drop would
    // SIGKILL it first, even while it saves a refreshed login.
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    #[cfg(unix)]
    command.process_group(0);
    let child = command.spawn().map_err(|error| crate::binary::explain_spawn_error(error, command.as_std().get_program()))?;
    let tree = ProcessTree::new(child.id().expect("spawned provider command"));
    let result = child.wait_with_output().await;
    drop(tree);
    result
}

/// Like [`output`], with `input` written to the command's stdin, then closed.
/// For prompts, which on the command line show in every process listing and
/// can exceed its length limit.
pub(crate) async fn output_with_input(command: &mut tokio::process::Command, input: &[u8]) -> std::io::Result<std::process::Output> {
    use tokio::io::AsyncWriteExt;
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| crate::binary::explain_spawn_error(error, command.as_std().get_program()))?;
    let tree = ProcessTree::new(child.id().expect("spawned provider command"));
    let stdin = child.stdin.take();
    let input = input.to_vec();
    // Written beside the wait: a command that answers before reading all of
    // its input must not block the write, nor the write block reading it.
    let writer = tokio::spawn(async move {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(&input).await;
        }
    });
    let result = child.wait_with_output().await;
    writer.abort();
    drop(tree);
    result
}

/// What a command wrote until it ended, or until it was stopped.
pub(crate) struct Partial {
    /// `None` when the command was stopped before it exited.
    pub status: Option<std::process::ExitStatus>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Like [`output`], but keeps what the command wrote even when it has to be stopped:
/// at `limit`, or as soon as `stop_early` says the output so far is enough. The stop
/// is the same graceful one a cancelled [`output`] gets.
pub(crate) async fn output_within(
    command: &mut tokio::process::Command,
    limit: Duration,
    stop_early: impl Fn(&[u8], &[u8]) -> bool,
) -> std::io::Result<Partial> {
    use std::sync::{Arc, Mutex};
    use tokio::io::AsyncReadExt;
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| crate::binary::explain_spawn_error(error, command.as_std().get_program()))?;
    let tree = ProcessTree::new(child.id().expect("spawned provider command"));
    let stdout = Arc::new(Mutex::new(Vec::new()));
    let stderr = Arc::new(Mutex::new(Vec::new()));
    fn pump<R: tokio::io::AsyncRead + Unpin + Send + 'static>(pipe: Option<R>, into: Arc<Mutex<Vec<u8>>>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let Some(mut pipe) = pipe else { return };
            let mut chunk = [0u8; 4096];
            while let Ok(read) = pipe.read(&mut chunk).await {
                if read == 0 {
                    break;
                }
                into.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).extend_from_slice(&chunk[..read]);
            }
        })
    }
    let readers = [pump(child.stdout.take(), stdout.clone()), pump(child.stderr.take(), stderr.clone())];
    let snapshot = |buffer: &Arc<Mutex<Vec<u8>>>| buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    let deadline = tokio::time::Instant::now() + limit;
    let mut status = None;
    loop {
        tokio::select! {
            exited = child.wait() => {
                status = exited.ok();
                break;
            }
            _ = tokio::time::sleep(Duration::from_millis(50)) => {
                if tokio::time::Instant::now() >= deadline || stop_early(&snapshot(&stdout), &snapshot(&stderr)) {
                    break;
                }
            }
        }
    }
    drop(tree);
    // A stopped command closes its pipes with it; a grandchild that kept them open is not waited for.
    for mut reader in readers {
        if tokio::time::timeout(Duration::from_millis(500), &mut reader).await.is_err() {
            reader.abort();
        }
    }
    Ok(Partial { status, stdout: snapshot(&stdout), stderr: snapshot(&stderr) })
}

#[cfg(test)]
mod guard_tests {
    use super::*;

    /// The guard process in tests: `spawn_guard` re-enters this test binary
    /// here. Without the pid variable this is an ordinary passing test.
    #[test]
    fn provider_guard_entry() {
        if let Ok(pid) = std::env::var("KOKO_TEST_PROVIDER_GUARD_PID") {
            std::process::exit(run_provider_guard(pid.parse().unwrap()));
        }
    }

    /// A stand-in daemon: starts a guarded server tree, records its pids,
    /// then waits to be killed. Without the folder variable this passes.
    #[test]
    fn guarded_parent_entry() {
        let Ok(dir) = std::env::var("KOKO_TEST_GUARDED_PARENT") else { return };
        let dir = std::path::PathBuf::from(dir);
        let child = spawn_server(&dir);
        let tree = ProcessTree::server(child.id());
        std::fs::write(dir.join("server-pid"), child.id().to_string()).unwrap();
        std::thread::sleep(Duration::from_secs(60));
        drop(tree);
        drop(child);
    }

    /// A long-lived server with no stdin, in its own group on Unix, with a
    /// descendant in that group whose pid it records.
    fn spawn_server(dir: &std::path::Path) -> std::process::Child {
        #[cfg(unix)]
        let mut command = {
            use std::os::unix::process::CommandExt;
            let mut command = std::process::Command::new("sh");
            command
                .current_dir(dir)
                .args(["-c", "sleep 60 & echo $! > descendant-pid; wait"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0);
            command
        };
        #[cfg(windows)]
        let mut command = {
            let mut command = std::process::Command::new("ping").no_window();
            command.current_dir(dir).args(["-t", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            command
        };
        command.spawn().unwrap()
    }

    fn alive(pid: u32) -> bool {
        #[cfg(unix)]
        {
            std::process::Command::new("/bin/kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().unwrap().success()
        }
        #[cfg(windows)]
        {
            root_alive(pid)
        }
    }

    fn recorded_pid(dir: &std::path::Path, name: &str) -> u32 {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            if let Ok(text) = std::fs::read_to_string(dir.join(name))
                && let Ok(pid) = text.trim().parse()
            {
                return pid;
            }
            assert!(std::time::Instant::now() < deadline, "{name} was never recorded");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn gone_within(pids: &[u32], within: Duration) -> bool {
        let deadline = std::time::Instant::now() + within;
        while pids.iter().any(|pid| alive(*pid)) {
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        true
    }

    fn cleanup(server: u32) {
        #[cfg(unix)]
        {
            let _ = std::process::Command::new("/bin/kill").args(["-KILL", "--", &format!("-{server}")]).stderr(Stdio::null()).status();
        }
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("taskkill").no_window().args(["/PID", &server.to_string(), "/T", "/F"]).output();
        }
    }

    /// The acceptance case: the parent is force-killed with no cleanup, and
    /// the server tree it started must not keep running.
    #[test]
    fn server_tree_stops_when_its_parent_is_force_killed() {
        let dir = tempfile::tempdir().unwrap();
        let mut parent = std::process::Command::new(std::env::current_exe().unwrap());
        parent
            .args(["--exact", "process_tree::guard_tests::guarded_parent_entry", "--nocapture"])
            .env("KOKO_TEST_GUARDED_PARENT", dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            parent.process_group(0);
        }
        let mut parent = parent.spawn().unwrap();
        let server = recorded_pid(dir.path(), "server-pid");
        #[cfg(unix)]
        let tree = vec![server, recorded_pid(dir.path(), "descendant-pid")];
        #[cfg(windows)]
        let tree = vec![server];
        assert!(tree.iter().all(|pid| alive(*pid)), "the server tree should be running before the kill");
        #[cfg(unix)]
        assert!(
            std::process::Command::new("/bin/kill").args(["-KILL", &parent.id().to_string()]).status().unwrap().success(),
            "force-killing the parent failed"
        );
        #[cfg(windows)]
        parent.kill().unwrap();
        parent.wait().unwrap();
        let gone = gone_within(&tree, TERMINATE_GRACE + Duration::from_secs(10));
        if !gone {
            cleanup(server);
        }
        assert!(gone, "server tree {tree:?} kept running after its parent was force-killed");
    }

    /// A planned stop still stops only this tree, with the guard enforcing
    /// the same grace after the tree is dropped.
    #[test]
    fn dropping_a_server_tree_stops_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut child = spawn_server(dir.path());
        let server = child.id();
        let tree = ProcessTree::server(server);
        #[cfg(unix)]
        let descendant = Some(recorded_pid(dir.path(), "descendant-pid"));
        #[cfg(windows)]
        let descendant = None;
        drop(tree);
        // The root is this process's child, so it counts as gone only once
        // reaped; a zombie still answers a liveness probe.
        let deadline = std::time::Instant::now() + TERMINATE_GRACE + Duration::from_secs(10);
        let gone = loop {
            let root_gone = matches!(child.try_wait(), Ok(Some(_)));
            if root_gone && descendant.is_none_or(|pid| !alive(pid)) {
                break true;
            }
            if std::time::Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        if !gone {
            cleanup(server);
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(gone, "server {server} kept running after its tree was dropped");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::process::Command;

    #[tokio::test]
    async fn collected_commands_preserve_output_and_cancel_their_descendants() {
        let result = output(Command::new("sh").args(["-c", "printf out; printf err >&2"])).await.unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, b"out");
        assert_eq!(result.stderr, b"err");
        let root = tempfile::tempdir().unwrap();
        let mut command = Command::new("sh");
        command.current_dir(root.path()).args(["-c", "(sleep 0.3; touch escaped) & wait"]);
        assert!(tokio::time::timeout(Duration::from_millis(40), output(&mut command)).await.is_err());
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!root.path().join("escaped").exists());
    }

    /// A cancelled probe gets SIGTERM, not SIGKILL, so a CLI that is saving a
    /// rotated login can finish the write before it exits.
    #[tokio::test]
    async fn cancelled_commands_may_finish_saving_before_they_exit() {
        let root = tempfile::tempdir().unwrap();
        let mut command = Command::new("sh");
        command.current_dir(root.path()).args(["-c", "trap 'sleep 0.3; touch saved; exit 0' TERM; touch started; sleep 30 & wait"]);
        let started = root.path().join("started");
        let run = tokio::spawn(async move { output(&mut command).await });
        while !started.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        run.abort();
        let saved = root.path().join("saved");
        tokio::time::timeout(Duration::from_secs(3), async {
            while !saved.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the cancelled command was killed before it could save");
    }

    #[tokio::test]
    async fn descendants_are_proven_stopped_after_the_root_exits() {
        let root = tempfile::tempdir().unwrap();
        let mut command = Command::new("sh");
        // The descendant ignores SIGTERM and outlives the root, which exits
        // at once: reporting "stopped" on the root's exit would overclaim.
        command
            .current_dir(root.path())
            .args(["-c", "trap '' TERM; sleep 30 & echo $! > pid"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child = command.spawn().unwrap();
        let tree = ProcessTree::new(child.id().unwrap());
        child.wait().await.unwrap();
        let pid_file = root.path().join("pid");
        while std::fs::read_to_string(&pid_file).map_or(true, |text| text.trim().is_empty()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().to_string();
        let alive = || std::process::Command::new("/bin/kill").args(["-0", &pid]).stderr(Stdio::null()).status().unwrap().success();
        assert!(alive(), "descendant should still run after the root exits");
        tree.terminate();
        assert!(tree.wait_descendants_stopped(Duration::from_millis(200)).await, "the whole tree is proven stopped");
        assert!(!alive(), "descendant {pid} survived the proven stop");
    }

    #[tokio::test]
    async fn processes_that_ignore_terminate_are_killed_after_the_grace() {
        let root = tempfile::tempdir().unwrap();
        let mut command = Command::new("sh");
        // The ignored signal is inherited, so the whole group ignores SIGTERM.
        command.current_dir(root.path()).args(["-c", "trap '' TERM; sleep 30 & echo $! > pid; wait"]);
        let pid_file = root.path().join("pid");
        let run = tokio::spawn(async move { output(&mut command).await });
        while std::fs::read_to_string(&pid_file).map_or(true, |text| text.trim().is_empty()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().to_string();
        run.abort();
        let alive = || std::process::Command::new("/bin/kill").args(["-0", &pid]).stderr(Stdio::null()).status().unwrap().success();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(alive(), "SIGTERM-ignoring process was killed before the grace period");
        tokio::time::sleep(TERMINATE_GRACE).await;
        assert!(!alive(), "process {pid} survived the grace period");
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::time::{Duration, Instant};
    use tokio::process::Command;

    #[test]
    fn root_probe_distinguishes_a_running_process_from_a_retained_exit() {
        assert!(root_alive(std::process::id()));
        let mut child = std::process::Command::new("cmd").no_window().args(["/d", "/c", "exit 0"]).spawn().unwrap();
        assert!(child.wait().unwrap().success());
        assert!(!root_alive(child.id()));
    }

    /// A launcher (`cmd`) that starts a long-lived `ping` grandchild, the
    /// shape of an npm `.cmd` shim or a `node` wrapper. With `then_exit`, the
    /// launcher quits once the grandchild runs; otherwise it keeps running.
    fn launcher(then_exit: bool) -> Command {
        let tail = if then_exit { "" } else { " & ping -t 127.0.0.1 >nul" };
        let mut command = Command::new("cmd").no_window();
        // The short wait first keeps the grandchild's start well clear of the
        // job assignment just after spawn.
        command
            .args(["/d", "/c", &format!("ping -n 2 127.0.0.1 >nul & start /b ping -t 127.0.0.1 >nul{tail}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    /// The launcher's `ping -t` child, found by its recorded parent id, which
    /// Windows keeps after the parent exits. Independent of the job under test.
    fn grandchild(launcher: u32) -> u32 {
        let query = format!(
            "Get-CimInstance Win32_Process -Filter 'ParentProcessId={launcher}' | Where-Object {{ $_.CommandLine -like '*ping*-t*' }} | Select-Object -First 1 -ExpandProperty ProcessId"
        );
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let output = std::process::Command::new("powershell")
                .no_window()
                .args(["-NoProfile", "-NonInteractive", "-Command", &query])
                .output()
                .expect("powershell");
            if let Ok(pid) = String::from_utf8_lossy(&output.stdout).trim().parse::<u32>() {
                return pid;
            }
            assert!(Instant::now() < deadline, "launcher {launcher} never started its grandchild");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Whether `pid` exits within `within`.
    async fn gone_within(pid: u32, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        while root_alive(pid) {
            if Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        true
    }

    fn kill(pid: u32) {
        let _ = std::process::Command::new("taskkill").no_window().args(["/PID", &pid.to_string(), "/F"]).output();
    }

    /// OpenCode's `Server` drops its `kill_on_drop` child before the tree:
    /// tokio kills only the launcher, and the grandchild must still go.
    #[tokio::test]
    async fn a_killed_launchers_grandchild_is_stopped_with_the_tree() {
        let mut command = launcher(false);
        command.kill_on_drop(true);
        let child = command.spawn().unwrap();
        let tree = ProcessTree::new(child.id().unwrap());
        assert!(tree.job.is_some(), "the launcher did not join a job");
        let root = tree.pid();
        let grandchild = tokio::task::spawn_blocking(move || grandchild(root)).await.unwrap();
        drop(child);
        drop(tree);
        if !gone_within(grandchild, TERMINATE_GRACE + Duration::from_secs(10)).await {
            kill(grandchild);
            panic!("grandchild {grandchild} outlived its killed launcher");
        }
    }

    /// A launcher that exits on its own leaves no link to its child; the job
    /// still reaches it.
    #[tokio::test]
    async fn an_exited_launchers_grandchild_is_stopped_with_the_tree() {
        let mut child = launcher(true).spawn().unwrap();
        let tree = ProcessTree::new(child.id().unwrap());
        let root = tree.pid();
        let grandchild = tokio::task::spawn_blocking(move || grandchild(root)).await.unwrap();
        child.wait().await.unwrap();
        assert!(root_alive(grandchild), "grandchild exited with its launcher");
        drop(tree);
        if !gone_within(grandchild, TERMINATE_GRACE + Duration::from_secs(10)).await {
            kill(grandchild);
            panic!("grandchild {grandchild} outlived its exited launcher");
        }
    }

    /// The job is only killed once the grace runs out, as on Unix.
    #[tokio::test]
    async fn a_running_tree_keeps_its_grace() {
        let mut command = Command::new("ping").no_window();
        command.args(["-t", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::null());
        let _child = command.spawn().unwrap();
        let tree = ProcessTree::new(_child.id().unwrap());
        let pid = tree.pid();
        let dropped = Instant::now();
        drop(tree);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(root_alive(pid), "the tree was killed before the grace period");
        assert!(gone_within(pid, TERMINATE_GRACE + Duration::from_secs(10)).await, "process {pid} survived the grace period");
        assert!(dropped.elapsed() >= TERMINATE_GRACE, "the tree was killed before the grace period");
    }
}
