//! Which processes a thread started, and stopping them.
//!
//! Every agent session and every thread terminal gets [`THREAD_MARKER`] in its environment, and every process they
//! start inherits it, also after `setsid`, `nohup` or a double fork. So a process belongs to a thread when its
//! environment names that thread. Linux reads `/proc/<pid>/environ`; macOS reads `KERN_PROCARGS2`. A process whose
//! environment can't be read is attributed only when it still descends from the thread's harness or terminal shell
//! (the parent walk). Windows doesn't let Koko read other processes' environments, so nothing is attributed there.
//!
//! What is never attributed: processes of other users, this daemon and its ancestors (the app that started it),
//! the desktop app, the harness itself and its process group (they stop with the session; a process in that group
//! is listed only when it listens on a port, a dev server the agent started in the foreground), and the shells of
//! the thread's terminals (their tab owns them).

use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// The environment variable that names the thread a process was started for.
pub const THREAD_MARKER: &str = "KOKO_THREAD_ID";

/// How long a stopped process gets to exit after SIGTERM before it is killed.
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
pub const STOP_GRACE: Duration = Duration::from_secs(5);

/// One process of this user, as the process table shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    /// When it started, in the system's own unit. A pid that a new process reused has another.
    pub start: u64,
    pub name: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    /// The value of [`THREAD_MARKER`] in its environment.
    pub marker: Option<String>,
    /// Whether its environment could be read at all. When it couldn't, only the parent walk can attribute it.
    pub environ_read: bool,
    /// Estimated footprint: the physical footprint on macOS, resident memory on
    /// Linux. Zero when the system would not say.
    pub memory_bytes: u64,
}

/// What is never attributed, whatever its environment says.
#[derive(Debug, Clone, Default)]
pub struct Exclusions {
    /// This daemon and its ancestors.
    pub protected: HashSet<u32>,
    /// The thread's live harness processes; their process groups stop with the session.
    pub harness: HashSet<u32>,
    /// The shells of the thread's terminals.
    pub shells: HashSet<u32>,
}

/// The processes `thread` started that still run. `listening` holds the pids that listen on a TCP port.
pub fn attributed(procs: &[Proc], thread: &str, exclusions: &Exclusions, listening: &HashSet<u32>) -> HashSet<u32> {
    let parent: HashMap<u32, u32> = procs.iter().map(|proc| (proc.pid, proc.ppid)).collect();
    let roots: HashSet<u32> = exclusions.harness.union(&exclusions.shells).copied().collect();
    procs
        .iter()
        .filter(|proc| {
            if exclusions.protected.contains(&proc.pid) || roots.contains(&proc.pid) || is_desktop_app(proc) {
                return false;
            }
            let marked = if proc.environ_read { proc.marker.as_deref() == Some(thread) } else { descends_from(proc.pid, &parent, &roots) };
            // A process still in a live harness's group stops with the session, unless it serves a port.
            marked && (!exclusions.harness.contains(&proc.pgid) || listening.contains(&proc.pid))
        })
        .map(|proc| proc.pid)
        .collect()
}

/// Whether one of `pid`'s ancestors is in `roots`.
fn descends_from(pid: u32, parent: &HashMap<u32, u32>, roots: &HashSet<u32>) -> bool {
    let mut current = pid;
    for _ in 0..64 {
        match parent.get(&current) {
            Some(&next) if next > 1 && next != current => {
                if roots.contains(&next) {
                    return true;
                }
                current = next;
            }
            _ => return false,
        }
    }
    false
}

/// The desktop app, should someone start it from a thread's terminal.
pub fn is_desktop_app(proc: &Proc) -> bool {
    proc.name.to_ascii_lowercase().starts_with("koko-gpuix")
        || proc
            .command
            .as_deref()
            .is_some_and(|command| command.contains("apps/gpuix/") || command.contains("Koko GPUIX") || command.contains("koko-gpuix"))
}

/// The outermost attributed processes: those whose parent the thread didn't start. Stopping one stops what runs below
/// it too.
pub fn outermost(procs: &[Proc], attributed: &HashSet<u32>) -> Vec<u32> {
    let mut roots: Vec<u32> =
        procs.iter().filter(|proc| attributed.contains(&proc.pid) && !attributed.contains(&proc.ppid)).map(|proc| proc.pid).collect();
    roots.sort_unstable();
    roots
}

/// `root` and every attributed process below it.
pub fn subtree(procs: &[Proc], attributed: &HashSet<u32>, root: u32) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for proc in procs.iter().filter(|proc| attributed.contains(&proc.pid)) {
        children.entry(proc.ppid).or_default().push(proc.pid);
    }
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !attributed.contains(&pid) || out.contains(&pid) {
            continue;
        }
        out.push(pid);
        stack.extend(children.get(&pid).into_iter().flatten());
    }
    out
}

/// This daemon and its ancestors.
pub fn own_lineage(procs: &[Proc]) -> HashSet<u32> {
    let parent: HashMap<u32, u32> = procs.iter().map(|proc| (proc.pid, proc.ppid)).collect();
    let mut out = HashSet::new();
    let mut pid = std::process::id();
    for _ in 0..64 {
        out.insert(pid);
        match parent.get(&pid) {
            Some(&next) if next > 1 && next != pid => pid = next,
            _ => break,
        }
    }
    out
}

/// The marker's value in a NUL-separated environment block.
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
pub fn marker_in(environ: &[u8]) -> Option<String> {
    let prefix = format!("{THREAD_MARKER}=");
    environ
        .split(|byte| *byte == 0)
        .find_map(|entry| entry.strip_prefix(prefix.as_bytes()))
        .map(|value| String::from_utf8_lossy(value).into_owned())
}

/// A command line for display: arguments joined by spaces, at most 300 characters.
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn display_command(args: &[&[u8]]) -> Option<String> {
    let joined = args.iter().filter(|arg| !arg.is_empty()).map(|arg| String::from_utf8_lossy(arg)).collect::<Vec<_>>().join(" ");
    let joined = joined.trim();
    if joined.is_empty() {
        return None;
    }
    Some(if joined.chars().count() > 300 { format!("{}…", joined.chars().take(299).collect::<String>()) } else { joined.to_string() })
}

/// A process's arguments and environment entries, borrowed from one buffer.
pub type ArgsAndEnv<'a> = (Vec<&'a [u8]>, Vec<&'a [u8]>);

/// Split a `KERN_PROCARGS2` buffer into its arguments and environment: `argc` (a native int), the executable path,
/// NUL padding, `argc` arguments, then environment entries until an empty one.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn parse_procargs2(buffer: &[u8]) -> Option<ArgsAndEnv<'_>> {
    let argc = i32::from_ne_bytes(buffer.get(..4)?.try_into().ok()?);
    let rest = &buffer[4..];
    let exec_end = rest.iter().position(|byte| *byte == 0)?;
    let mut cursor = exec_end;
    while rest.get(cursor) == Some(&0) {
        cursor += 1;
    }
    let mut strings = rest[cursor..].split(|byte| *byte == 0);
    let args: Vec<&[u8]> = strings.by_ref().take(usize::try_from(argc).ok()?).collect();
    let env: Vec<&[u8]> = strings.take_while(|entry| !entry.is_empty()).collect();
    Some((args, env))
}

// ---- the process table ----

/// Whether this system can tell which processes a thread started.
pub const SUPPORTED: bool = cfg!(any(target_os = "linux", target_os = "macos"));

/// Every process of this user. `None` where the system can't list them with their environment.
pub fn snapshot() -> Option<Vec<Proc>> {
    #[cfg(target_os = "linux")]
    {
        linux::snapshot()
    }
    #[cfg(target_os = "macos")]
    {
        macos::snapshot()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        None
    }
}

/// The start time of `pid` now, or `None` when it no longer runs (or is a zombie waiting for its parent).
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
pub fn start_of(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        linux::read_stat(pid).filter(|stat| stat.state != 'Z').map(|stat| stat.start)
    }
    #[cfg(target_os = "macos")]
    {
        macos::bsdinfo(pid)
            .filter(|info| info.pbi_status != 5 /* SZOMB */)
            .map(|info| info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Stop these processes: SIGTERM, then SIGKILL for any still running after [`STOP_GRACE`]. Each pid comes with the
/// start time it had when it was attributed, so a pid that a new process took meanwhile is never signalled. Returns
/// the pids that are gone.
pub async fn stop(targets: &[(u32, u64)]) -> Vec<u32> {
    #[cfg(unix)]
    {
        let same = |pid: u32, start: u64| start_of(pid) == Some(start);
        let mut waiting: Vec<(u32, u64)> = Vec::new();
        for &(pid, start) in targets {
            if pid > 1 && same(pid, start) {
                // SAFETY: kill only sends a signal; the pid was checked to be the attributed process just now.
                unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
                waiting.push((pid, start));
            }
        }
        let deadline = tokio::time::Instant::now() + STOP_GRACE;
        while waiting.iter().any(|&(pid, start)| same(pid, start)) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        for &(pid, start) in &waiting {
            if same(pid, start) {
                // SAFETY: as above.
                unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            }
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while waiting.iter().any(|&(pid, start)| same(pid, start)) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        targets.iter().filter(|&&(pid, start)| !same(pid, start)).map(|&(pid, _)| pid).collect()
    }
    #[cfg(not(unix))]
    {
        // Nothing is attributed where the environment can't be read, so there is nothing to stop.
        let _ = targets;
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{Proc, display_command, marker_in};

    pub struct Stat {
        pub state: char,
        pub ppid: u32,
        pub pgid: u32,
        pub start: u64,
    }

    /// The fields of `/proc/<pid>/stat` after the command name, which can hold spaces and parentheses.
    pub fn read_stat(pid: u32) -> Option<Stat> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let after = &text[text.rfind(')')? + 2..];
        let fields: Vec<&str> = after.split_whitespace().collect();
        // Field 3 is the state, 4 the parent, 5 the group, 22 the start time (1-based, counting pid and comm).
        Some(Stat {
            state: fields.first()?.chars().next()?,
            ppid: fields.get(1)?.parse().ok()?,
            pgid: fields.get(2)?.parse().ok()?,
            start: fields.get(19)?.parse().ok()?,
        })
    }

    /// The owner and resident memory from `/proc/<pid>/status`, in one read.
    fn status_of(pid: u32) -> Option<(u32, u64)> {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        let mut uid = None;
        let mut rss_bytes = 0;
        for line in status.lines() {
            if let Some(ids) = line.strip_prefix("Uid:") {
                uid = ids.split_whitespace().next().and_then(|id| id.parse().ok());
            } else if let Some(kib) = line.strip_prefix("VmRSS:") {
                rss_bytes = kib.split_whitespace().next().and_then(|value| value.parse::<u64>().ok()).unwrap_or(0) * 1024;
            }
        }
        Some((uid?, rss_bytes))
    }

    pub fn snapshot() -> Option<Vec<Proc>> {
        // SAFETY: getuid has no arguments and cannot fail.
        let me = unsafe { libc::getuid() };
        let mut out = Vec::new();
        for entry in std::fs::read_dir("/proc").ok()?.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else { continue };
            let Some((_, memory_bytes)) = status_of(pid).filter(|(uid, _)| *uid == me) else { continue };
            let Some(stat) = read_stat(pid).filter(|stat| stat.state != 'Z') else { continue };
            let environ = std::fs::read(format!("/proc/{pid}/environ")).ok();
            let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            let args: Vec<&[u8]> = cmdline.split(|byte| *byte == 0).collect();
            out.push(Proc {
                pid,
                ppid: stat.ppid,
                pgid: stat.pgid,
                start: stat.start,
                name: std::fs::read_to_string(format!("/proc/{pid}/comm")).map(|name| name.trim().to_string()).unwrap_or_default(),
                command: display_command(&args),
                cwd: std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|path| path.display().to_string()),
                marker: environ.as_deref().and_then(marker_in),
                environ_read: environ.is_some(),
                memory_bytes,
            });
        }
        Some(out)
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{Proc, display_command, marker_in, parse_procargs2};
    use std::ffi::CStr;

    pub fn bsdinfo(pid: u32) -> Option<libc::proc_bsdinfo> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: the buffer is a zeroed proc_bsdinfo of the size passed.
        let read = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
        (read == size).then_some(info)
    }

    fn cwd(pid: u32) -> Option<String> {
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        // SAFETY: as in `bsdinfo`.
        let read = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut info).cast(), size) };
        if read != size {
            return None;
        }
        // SAFETY: the path is a NUL-terminated C string inside the fixed buffer.
        let path = unsafe { CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast()) };
        Some(path.to_string_lossy().into_owned()).filter(|path| !path.is_empty())
    }

    /// The raw `KERN_PROCARGS2` block of `pid`: arguments and environment. Readable for this user's processes.
    fn procargs(pid: u32) -> Option<Vec<u8>> {
        let mut size: libc::size_t = 0;
        let mut argmax: libc::c_int = 0;
        let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
        let mut len = std::mem::size_of::<libc::c_int>();
        // SAFETY: reads one int into `argmax`.
        if unsafe { libc::sysctl(mib.as_mut_ptr(), 2, (&raw mut argmax).cast(), &mut len, std::ptr::null_mut(), 0) } != 0 {
            return None;
        }
        let mut buffer = vec![0u8; usize::try_from(argmax).ok()?];
        size += buffer.len();
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
        // SAFETY: the buffer has `size` bytes; the kernel writes at most that and updates `size`.
        if unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buffer.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0 {
            return None;
        }
        buffer.truncate(size);
        Some(buffer)
    }

    /// The physical footprint the system charges to `pid`, the figure Activity
    /// Monitor shows. Zero when the kernel will not say (a process on its way out).
    fn footprint(pid: u32) -> u64 {
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: the buffer is a zeroed rusage_info_v2, the flavor asked for.
        let read = unsafe { libc::proc_pid_rusage(pid as libc::c_int, libc::RUSAGE_INFO_V2, (&raw mut info).cast()) };
        if read == 0 { info.ri_phys_footprint } else { 0 }
    }

    pub fn snapshot() -> Option<Vec<Proc>> {
        // SAFETY: getuid has no arguments and cannot fail.
        let me = unsafe { libc::getuid() };
        // SAFETY: a null buffer asks for the number of pids.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return None;
        }
        let mut pids = vec![0 as libc::pid_t; count as usize + 64];
        let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: the buffer holds `bytes` bytes of pids.
        let listed = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        if listed <= 0 {
            return None;
        }
        pids.truncate(listed as usize);
        let mut out = Vec::new();
        for pid in pids.into_iter().filter_map(|pid| u32::try_from(pid).ok()).filter(|pid| *pid > 0) {
            let Some(info) = bsdinfo(pid) else { continue };
            if info.pbi_uid != me || info.pbi_status == 5 {
                continue;
            }
            // SAFETY: pbi_comm is NUL-terminated within its array.
            let name = unsafe { CStr::from_ptr(info.pbi_comm.as_ptr()) }.to_string_lossy().into_owned();
            let block = procargs(pid);
            let parsed = block.as_deref().and_then(parse_procargs2);
            let environ: Option<Vec<u8>> = parsed.as_ref().map(|(_, env)| env.join(&0u8));
            out.push(Proc {
                pid,
                ppid: info.pbi_ppid,
                pgid: info.pbi_pgid,
                start: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
                name,
                command: parsed.as_ref().and_then(|(args, _)| display_command(args)),
                cwd: cwd(pid),
                marker: environ.as_deref().and_then(marker_in),
                environ_read: environ.is_some(),
                memory_bytes: footprint(pid),
            });
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, pgid: u32, marker: Option<&str>) -> Proc {
        Proc {
            pid,
            ppid,
            pgid,
            start: u64::from(pid),
            name: format!("p{pid}"),
            command: None,
            cwd: None,
            marker: marker.map(str::to_string),
            environ_read: true,
            memory_bytes: 0,
        }
    }

    #[test]
    fn a_marked_process_is_found_after_it_leaves_the_harness_and_unmarked_ones_never_are() {
        let thread = "t-1";
        let procs = vec![
            proc(10, 1, 10, None),          // the daemon
            proc(20, 10, 20, Some(thread)), // the harness
            proc(21, 20, 20, Some(thread)), // an MCP server in the harness's group
            proc(30, 1, 30, Some(thread)),  // a server that daemonized: reparented to init, its own session
            proc(31, 30, 30, Some(thread)), // its worker
            proc(40, 1, 40, None),          // the user's own server, unmarked
            proc(41, 20, 20, None),         // unmarked even though the harness started it (it cleared its env)
            proc(50, 1, 50, Some("t-2")),   // another thread's server
            proc(22, 20, 20, Some(thread)), // a dev server in the harness's group that listens
        ];
        let exclusions = Exclusions { protected: [10].into(), harness: [20].into(), shells: HashSet::new() };
        let found = attributed(&procs, thread, &exclusions, &[22].into());
        assert_eq!(found, HashSet::from([30, 31, 22]));
        assert_eq!(outermost(&procs, &found), vec![22, 30]);
        let mut below = subtree(&procs, &found, 30);
        below.sort_unstable();
        assert_eq!(below, vec![30, 31]);
    }

    #[test]
    fn without_a_readable_environment_only_descendants_of_the_harness_or_a_terminal_count() {
        let mut child = proc(60, 55, 60, None);
        child.environ_read = false;
        let mut stray = proc(61, 1, 61, None);
        stray.environ_read = false;
        let procs = vec![proc(55, 1, 55, Some("t")), child, stray];
        let exclusions = Exclusions { protected: HashSet::new(), harness: HashSet::new(), shells: [55].into() };
        assert_eq!(attributed(&procs, "t", &exclusions, &HashSet::new()), HashSet::from([60]));
    }

    #[test]
    fn daemon_lineage_and_the_desktop_app_are_never_attributed() {
        let mut app = proc(70, 1, 70, Some("t"));
        app.command = Some("/home/me/koko/apps/gpuix/node_modules/.bin/bun src/main.tsx".into());
        let procs = vec![proc(5, 1, 5, Some("t")), app];
        let exclusions = Exclusions { protected: [5].into(), ..Default::default() };
        assert!(attributed(&procs, "t", &exclusions, &HashSet::new()).is_empty());
    }

    #[test]
    fn procargs2_splits_arguments_from_the_environment() {
        let mut buffer = 2i32.to_ne_bytes().to_vec();
        buffer.extend_from_slice(b"/usr/bin/python3\0\0\0\0python3\0-m\0KOKO_THREAD_ID=abc\0HOME=/u\0\0junk");
        let (args, env) = parse_procargs2(&buffer).unwrap();
        assert_eq!(args, vec![b"python3".as_slice(), b"-m".as_slice()]);
        assert_eq!(marker_in(&env.join(&0u8)), Some("abc".into()));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_marked_process_that_daemonized_is_found_and_stopped_and_an_unmarked_one_is_left() {
        let thread = format!("test-{}", uuid::Uuid::now_v7());
        // setsid puts the sleeper in its own session and group; the subshell exits so init adopts it.
        let spawn = |marker: Option<&str>| {
            let mut command = std::process::Command::new("sh");
            command.args(["-c", "setsid sleep 60 >/dev/null 2>&1 < /dev/null & echo $!"]);
            command.env_remove(THREAD_MARKER);
            if let Some(marker) = marker {
                command.env(THREAD_MARKER, marker);
            }
            let output = command.output().unwrap();
            String::from_utf8(output.stdout).unwrap().trim().parse::<u32>().unwrap()
        };
        let marked = spawn(Some(&thread));
        let unmarked = spawn(None);
        let procs = snapshot().unwrap();
        let exclusions = Exclusions { protected: own_lineage(&procs), ..Default::default() };
        let found = attributed(&procs, &thread, &exclusions, &HashSet::new());
        assert_eq!(found, HashSet::from([marked]), "only the marked sleeper belongs to the thread");
        let targets: Vec<(u32, u64)> = procs.iter().filter(|proc| found.contains(&proc.pid)).map(|proc| (proc.pid, proc.start)).collect();
        assert_eq!(stop(&targets).await, vec![marked]);
        assert!(start_of(marked).is_none(), "the marked process is gone");
        assert!(start_of(unmarked).is_some(), "the unmarked process still runs");
        // SAFETY: test cleanup of the sleeper this test started.
        unsafe { libc::kill(unmarked as libc::pid_t, libc::SIGKILL) };
    }
}
