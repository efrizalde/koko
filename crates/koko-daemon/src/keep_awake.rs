//! Keep-awake hold for `settings.background.keep_awake_while_working` (#284).
//!
//! While the setting is on and any agent work is running on this machine, the
//! daemon holds an OS power assertion so idle sleep cannot stall unattended
//! work. That covers running turns and the awaited background work that can
//! outlive them (#469): subagents, and processes or monitors the agent has
//! not detached. A detached background command, such as a dev server the
//! agent does not wait on, never holds the machine awake. The assertion only
//! defers idle sleep: the display may still sleep, sleep the user asks for
//! (lid, power button, menu) still works, and nothing here ever wakes a
//! sleeping machine. The hold releases when the last covered work settles,
//! the moment the setting turns off, and on daemon shutdown; if the daemon
//! dies outright, the OS drops the assertion with the process (on Linux the
//! inhibitor child's stdin pipe closes and it exits).
//!
//! The controller re-reads the work counts every second while the setting is
//! on instead of tracking turn events, so a missed event can never wedge the
//! hold on or off. Turning the setting off wakes it immediately through the
//! settings broadcast.

use std::time::{Duration, Instant};

use koko_protocol::methods::KeepAwakeStatus;
use koko_protocol::{RuntimeTask, RuntimeTaskKind};

use crate::state::AppState;

/// How often the controller re-checks for running turns while the setting is
/// on. Bounds how late the hold can engage or release.
const TICK: Duration = Duration::from_secs(1);
/// After a failed acquire, wait this long before trying again while work is
/// still running, so a host without a usable assertion is not respawned at.
const RETRY_AFTER: Duration = Duration::from_secs(30);

/// Whether one background task is awaited work the hold covers (#469): it is
/// still active, and the agent still waits on it. A subagent counts even in
/// the background, because its result is what the thread waits for. A
/// process or monitor counts only while it is not detached; once detached
/// (a dev server, a long-running watcher) nothing waits on its exit, and
/// holding for it could keep the machine awake indefinitely.
pub(crate) fn task_holds_awake(task: &RuntimeTask) -> bool {
    task.status.is_active() && !(task.backgrounded && task.kind != RuntimeTaskKind::Agent)
}

/// The hold is wanted exactly while the setting is on and covered work is
/// running: a turn, or awaited background work that outlived its turn.
/// Threads waiting for an approval count as running (`threads_running`):
/// the turn has not settled, and sleep would stall the answer's arrival.
pub fn desired(enabled: bool, running_threads: usize, awaited_background: usize) -> bool {
    enabled && (running_threads > 0 || awaited_background > 0)
}

/// Whether this host has a power assertion Koko can hold. Linux needs
/// `systemd-inhibit` (logind); a host without it reports
/// [`KeepAwakeStatus::Unsupported`] in Settings instead of pretending.
pub fn supported() -> bool {
    #[cfg(any(target_os = "macos", windows))]
    {
        true
    }
    #[cfg(target_os = "linux")]
    {
        which::which("systemd-inhibit").is_ok()
    }
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        false
    }
}

/// Status before the controller's first pass.
pub fn initial_status() -> KeepAwakeStatus {
    if supported() { KeepAwakeStatus::Released } else { KeepAwakeStatus::Unsupported }
}

fn set_status(state: &AppState, status: KeepAwakeStatus) {
    *state.keep_awake.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = status;
}

/// Runs until shutdown, holding the assertion while [`desired`] holds.
pub async fn run(state: AppState) {
    let mut settings_changed = state.settings.subscribe();
    let mut hold: Option<platform::Hold> = None;
    let mut failed = false;
    let mut retry_at = Instant::now();
    let mut last_error: Option<String> = None;
    loop {
        let enabled = state.settings.get().background.keep_awake_while_working;
        let running = if enabled { state.store.threads_running().map(|threads| threads.len()).unwrap_or(0) } else { 0 };
        let background = if enabled { state.orchestrator.awaited_background_work().await } else { 0 };
        if desired(enabled, running, background) {
            if hold.as_mut().is_some_and(|hold| !hold.alive()) {
                hold = None;
                failed = true;
                retry_at = Instant::now() + RETRY_AFTER;
                tracing::warn!("keep-awake hold was lost while agents are working");
            }
            if hold.is_none() && Instant::now() >= retry_at {
                match tokio::task::spawn_blocking(platform::acquire).await {
                    Ok(Ok(acquired)) => {
                        hold = Some(acquired);
                        failed = false;
                        last_error = None;
                        tracing::info!(running, background, "holding this computer awake while agents work");
                    }
                    Ok(Err(error)) => {
                        failed = true;
                        retry_at = Instant::now() + RETRY_AFTER;
                        if last_error.as_deref() != Some(error.as_str()) {
                            tracing::warn!(%error, "could not hold this computer awake");
                            last_error = Some(error);
                        }
                    }
                    Err(error) => {
                        failed = true;
                        retry_at = Instant::now() + RETRY_AFTER;
                        tracing::warn!(%error, "keep-awake acquire task failed");
                    }
                }
            }
        } else {
            if hold.take().is_some() {
                tracing::info!("released the keep-awake hold");
            }
            failed = false;
            retry_at = Instant::now();
        }
        set_status(
            &state,
            if !supported() || (desired(enabled, running, background) && failed) {
                KeepAwakeStatus::Unsupported
            } else if hold.is_some() {
                KeepAwakeStatus::Held
            } else {
                KeepAwakeStatus::Released
            },
        );
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = settings_changed.recv() => {}
            _ = tokio::time::sleep(if enabled { TICK } else { RETRY_AFTER }) => {}
        }
    }
    // Dropping the hold releases the assertion on the way out.
    drop(hold);
    set_status(&state, initial_status());
}

#[cfg(target_os = "macos")]
mod platform {
    //! `IOPMAssertionCreateWithName` with `PreventUserIdleSystemSleep`: idle
    //! system sleep is deferred, the display may sleep, and user-initiated
    //! sleep is untouched.

    use std::ffi::{CString, c_char, c_void};

    type CFStringRef = *const c_void;
    type IOPMAssertionID = u32;

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            assertion_level: u32,
            assertion_name: CFStringRef,
            assertion_id: *mut IOPMAssertionID,
        ) -> i32;
        fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(alloc: *const c_void, c_str: *const c_char, encoding: u32) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_IOPM_ASSERTION_LEVEL_ON: u32 = 255;

    pub struct Hold {
        id: IOPMAssertionID,
    }

    fn cf_string(text: &str) -> Result<CFStringRef, String> {
        let c_text = CString::new(text).map_err(|_| "assertion text contains a NUL".to_string())?;
        // SAFETY: c_text is a valid NUL-terminated string for the call.
        let string = unsafe { CFStringCreateWithCString(std::ptr::null(), c_text.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
        if string.is_null() { Err("CFStringCreateWithCString failed".into()) } else { Ok(string) }
    }

    pub fn acquire() -> Result<Hold, String> {
        let kind = cf_string("PreventUserIdleSystemSleep")?;
        let name = cf_string("Koko agents working")?;
        let mut id: IOPMAssertionID = 0;
        // SAFETY: kind and name are live CFStrings; id is a valid out-pointer.
        let result = unsafe { IOPMAssertionCreateWithName(kind, K_IOPM_ASSERTION_LEVEL_ON, name, &mut id) };
        // SAFETY: both strings were created above and are released once.
        unsafe {
            CFRelease(kind);
            CFRelease(name);
        }
        if result == 0 { Ok(Hold { id }) } else { Err(format!("IOPMAssertionCreateWithName failed with {result}")) }
    }

    impl Hold {
        pub fn alive(&mut self) -> bool {
            true
        }
    }

    impl Drop for Hold {
        fn drop(&mut self) {
            // SAFETY: id came from a successful create and is released once.
            unsafe { IOPMAssertionRelease(self.id) };
        }
    }
}

#[cfg(windows)]
mod platform {
    //! `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`: idle
    //! sleep is deferred, the display may sleep, and user-initiated sleep is
    //! untouched. The state belongs to the calling thread, so a dedicated
    //! thread owns it for the hold's whole life.

    use std::sync::mpsc;

    use windows_sys::Win32::System::Power::{ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState};

    enum Command {
        Release(mpsc::Sender<()>),
    }

    pub struct Hold {
        commands: Option<mpsc::Sender<Command>>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    pub fn acquire() -> Result<Hold, String> {
        let (commands, inbox) = mpsc::channel::<Command>();
        let (ready, outcome) = mpsc::channel::<Result<(), String>>();
        let thread = std::thread::Builder::new()
            .name("koko-keep-awake".into())
            .spawn(move || {
                // SAFETY: plain Win32 call with constant flags.
                let previous = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
                if previous == 0 {
                    let _ = ready.send(Err("SetThreadExecutionState failed".into()));
                    return;
                }
                let _ = ready.send(Ok(()));
                if let Ok(Command::Release(done)) = inbox.recv() {
                    // SAFETY: same thread that set the state clears it.
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                    let _ = done.send(());
                }
            })
            .map_err(|error| format!("could not start the keep-awake thread: {error}"))?;
        match outcome.recv() {
            Ok(Ok(())) => Ok(Hold { commands: Some(commands), thread: Some(thread) }),
            Ok(Err(error)) => {
                let _ = thread.join();
                Err(error)
            }
            Err(_) => {
                let _ = thread.join();
                Err("keep-awake thread exited before holding".into())
            }
        }
    }

    impl Hold {
        pub fn alive(&mut self) -> bool {
            self.thread.as_ref().is_some_and(|thread| !thread.is_finished())
        }
    }

    impl Drop for Hold {
        fn drop(&mut self) {
            if let Some(commands) = self.commands.take() {
                let (done, released) = mpsc::channel();
                if commands.send(Command::Release(done)).is_ok() {
                    let _ = released.recv();
                }
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    //! A `systemd-inhibit --what=sleep --mode=block` child running `cat`:
    //! logind defers idle sleep while the inhibitor lock is held, the display
    //! may sleep, and user-initiated sleep is untouched. `cat` reads the
    //! pipe we hold open, so the lock also releases if the daemon dies.

    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::time::Duration;

    pub struct Hold {
        child: Child,
        // Held open for the hold's life; closing it lets `cat` exit.
        _stdin: Option<ChildStdin>,
    }

    /// The inhibitor command, split out so tests can pin what is held:
    /// `sleep` only, never `idle` (the display may sleep) and never
    /// `handle-lid-switch`/`handle-power-key` (user sleep still works).
    pub fn inhibit_args() -> [&'static str; 5] {
        ["--what=sleep", "--who=Koko", "--why=Agents are working", "--mode=block", "cat"]
    }

    pub fn acquire() -> Result<Hold, String> {
        let mut child = Command::new("systemd-inhibit")
            .args(inhibit_args())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("could not start systemd-inhibit: {error}"))?;
        let stdin = child.stdin.take();
        // Without logind the child exits at once; give it a moment so a dead
        // hold is reported as a failure instead of a silent no-op.
        std::thread::sleep(Duration::from_millis(150));
        match child.try_wait() {
            Ok(Some(status)) => Err(format!("systemd-inhibit exited with {status}")),
            Ok(None) => Ok(Hold { child, _stdin: stdin }),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(format!("could not check systemd-inhibit: {error}"))
            }
        }
    }

    impl Hold {
        pub fn alive(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }
    }

    impl Drop for Hold {
        fn drop(&mut self) {
            // Close the pipe first so `cat` exits on its own, then make sure.
            self._stdin = None;
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
    pub struct Hold;

    pub fn acquire() -> Result<Hold, String> {
        Err("this platform has no power assertion Koko can hold".into())
    }

    impl Hold {
        pub fn alive(&mut self) -> bool {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hold_is_wanted_only_while_enabled_and_working() {
        assert!(!desired(false, 0, 0), "off and idle");
        assert!(!desired(false, 3, 2), "off never holds, however busy");
        assert!(!desired(true, 0, 0), "on but settled releases");
        assert!(desired(true, 1, 0), "first running turn acquires");
        assert!(desired(true, 5, 0));
        assert!(desired(true, 0, 1), "awaited background work outliving its turn keeps the hold");
    }

    fn task(kind: RuntimeTaskKind, status: koko_protocol::RuntimeTaskStatus, backgrounded: bool) -> RuntimeTask {
        RuntimeTask {
            id: "task".into(),
            thread_id: uuid::Uuid::now_v7(),
            origin_turn_id: uuid::Uuid::now_v7(),
            started_seq: 0,
            updated_seq: 0,
            kind,
            status,
            title: "work".into(),
            detail: None,
            provider_type: None,
            parent_id: None,
            tool_call_id: None,
            provider_thread_id: None,
            model: None,
            effort: None,
            backgrounded,
            last_tool_name: None,
            usage: None,
            stats: Default::default(),
            capabilities: Default::default(),
            started_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
            completed_at: None,
        }
    }

    #[test]
    fn awaited_background_work_holds_and_detached_commands_do_not() {
        use koko_protocol::RuntimeTaskStatus as Status;
        assert!(task_holds_awake(&task(RuntimeTaskKind::Agent, Status::Running, true)), "a background subagent is awaited");
        assert!(task_holds_awake(&task(RuntimeTaskKind::Agent, Status::Waiting, false)));
        assert!(task_holds_awake(&task(RuntimeTaskKind::Process, Status::Running, false)), "a process the agent waits on");
        assert!(task_holds_awake(&task(RuntimeTaskKind::Monitor, Status::Waiting, false)));
        assert!(!task_holds_awake(&task(RuntimeTaskKind::Process, Status::Running, true)), "a detached command, such as a dev server");
        assert!(!task_holds_awake(&task(RuntimeTaskKind::Monitor, Status::Waiting, true)), "a detached monitor");
        assert!(!task_holds_awake(&task(RuntimeTaskKind::Agent, Status::Completed, true)), "settled work releases");
        assert!(!task_holds_awake(&task(RuntimeTaskKind::Process, Status::Failed, false)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_holds_sleep_only_and_never_the_lid_or_power_key() {
        let args = platform::inhibit_args();
        assert!(args.contains(&"--what=sleep"));
        assert!(args.contains(&"--mode=block"));
        assert!(!args.iter().any(|arg| arg.contains("idle")), "the display may sleep");
        assert!(!args.iter().any(|arg| arg.contains("lid") || arg.contains("power-key")), "user sleep still works");
    }
}
