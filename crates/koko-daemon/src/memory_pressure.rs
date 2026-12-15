//! The low-memory warning (#493): when macOS reports warning or critical memory
//! pressure and everything Koko runs together passes a high footprint threshold,
//! say how much of it is agents and which threads they belong to.
//!
//! The combined footprint counts each process once: the desktop app, this
//! daemon, every thread's agent (its harness, the processes it started, and
//! anything still carrying the thread's marker after daemonizing), terminals,
//! and their children. A harness process several threads share is one shared
//! server, grouped under its provider instead of charged to a thread. Figures
//! are estimates (physical footprint on macOS, resident memory on Linux) and
//! nothing is ever stopped from here.
//!
//! The warning latches: a short dip in pressure or usage does not flicker it
//! away. It clears only after the pressure is normal or the footprint stays
//! under a lower line for [`CLEAR_AFTER`]. The process table is walked at most
//! once per [`CACHE_TTL`], and a warning poll at normal pressure never walks it
//! at all; only the diagnostics panel (`memory_detail`) always measures.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use koko_protocol::{MachineMemory, MemoryContributor, MemoryPressure, ProjectId, ProviderKind, ThreadId};

use crate::auth::Principal;
use crate::settle::procs::{self, Proc};
use crate::state::AppState;

const GIB: u64 = 1 << 30;
/// How long a measured breakdown is reused. Stopping an agent shows up within
/// this plus one poll.
const CACHE_TTL: Duration = Duration::from_secs(10);
/// How long the clear conditions must hold before a shown warning goes away.
const CLEAR_AFTER: Duration = Duration::from_secs(30);
/// The most contributors reported, largest first.
const MAX_CONTRIBUTORS: usize = 8;

/// The combined footprint that, under pressure, is worth a warning: a fifth of
/// the machine's memory, never under 3 GiB (ordinary use stays quiet) and never
/// over 8 GiB (a big machine still hears about a runaway agent).
pub(crate) fn threshold_bytes(memory_total_bytes: u64) -> u64 {
    (memory_total_bytes / 5).clamp(3 * GIB, 8 * GIB)
}

/// The operating system's pressure level. Only macOS reports a comparable one.
pub(crate) fn pressure() -> MemoryPressure {
    #[cfg(target_os = "macos")]
    {
        // kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical.
        let name = c"kern.memorystatus_vm_pressure_level";
        let mut level: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>();
        // SAFETY: reads one int into `level`; the name is a static C string.
        let read = unsafe { libc::sysctlbyname(name.as_ptr(), (&raw mut level).cast(), &mut len, std::ptr::null_mut(), 0) };
        if read != 0 {
            return MemoryPressure::Unknown;
        }
        match level {
            1 => MemoryPressure::Normal,
            2 => MemoryPressure::Warning,
            4.. => MemoryPressure::Critical,
            _ => MemoryPressure::Unknown,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        MemoryPressure::Unknown
    }
}

fn elevated(pressure: MemoryPressure) -> bool {
    matches!(pressure, MemoryPressure::Warning | MemoryPressure::Critical)
}

/// The warning's latch, as a pure step over readings so the hysteresis is testable.
#[derive(Debug, Default)]
struct Latch {
    showing: bool,
    /// When the clear conditions first held while showing.
    clearing_since: Option<Instant>,
}

impl Latch {
    fn step(&mut self, pressure: MemoryPressure, total_bytes: u64, threshold: u64, now: Instant) -> bool {
        if !self.showing {
            self.showing = elevated(pressure) && total_bytes >= threshold;
            self.clearing_since = None;
            return self.showing;
        }
        // Clear only once the pressure is normal or usage has really dropped,
        // and either has held for a while: a short dip changes nothing.
        let clear = !elevated(pressure) || total_bytes < threshold * 17 / 20;
        if !clear {
            self.clearing_since = None;
            return true;
        }
        let since = *self.clearing_since.get_or_insert(now);
        if now.duration_since(since) >= CLEAR_AFTER {
            self.showing = false;
            self.clearing_since = None;
        }
        self.showing
    }
}

/// What one process is charged to. Each pid gets exactly one owner.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Owner {
    Desktop,
    Daemon,
    Terminal,
    Agent(ThreadId),
    /// A server several threads share, grouped by provider.
    Shared(ProviderKind),
    /// Agent processes whose thread is gone.
    OtherAgents,
}

/// A thread's identity for the contributor list.
#[derive(Debug, Clone)]
pub(crate) struct ThreadMeta {
    pub title: String,
    pub provider: ProviderKind,
    pub project_id: ProjectId,
}

/// A measured breakdown before the caller's view of it is applied.
#[derive(Debug, Clone)]
struct Breakdown {
    desktop_bytes: u64,
    daemon_bytes: u64,
    agents_bytes: u64,
    terminals_bytes: u64,
    contributors: Vec<MemoryContributor>,
    /// Each contributor's project, for filtering a restricted caller.
    contributor_projects: Vec<Option<ProjectId>>,
}

impl Breakdown {
    fn total_bytes(&self) -> u64 {
        self.desktop_bytes + self.daemon_bytes + self.agents_bytes + self.terminals_bytes
    }
}

/// Charge every process in `procs` to one owner and sum the estimates.
///
/// Order matters where trees overlap: a shared harness first, then each
/// thread's harness, then terminal shells, then anything still carrying a
/// thread's marker (tools and servers an agent left running), then the desktop
/// app and the daemon with whatever else they started. A walk never crosses
/// into another owner's root, so the desktop tree that launched the daemon
/// does not swallow the agents below it.
fn aggregate(
    procs: &[Proc],
    daemon_pid: u32,
    harness: &[(ThreadId, u32)],
    shells: &[u32],
    threads: &HashMap<ThreadId, ThreadMeta>,
) -> Breakdown {
    let by_pid: HashMap<u32, &Proc> = procs.iter().map(|proc| (proc.pid, proc)).collect();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for proc in procs {
        children.entry(proc.ppid).or_default().push(proc.pid);
    }
    let desktop_roots: HashSet<u32> = procs.iter().filter(|proc| procs::is_desktop_app(proc)).map(|proc| proc.pid).collect();
    let harness_pids: HashSet<u32> = harness.iter().map(|(_, pid)| *pid).collect();
    let shell_pids: HashSet<u32> = shells.iter().copied().collect();

    let mut owner: HashMap<u32, Owner> = HashMap::new();
    // Charge `root` and its descendants, stopping at roots of other owners.
    let charge = |owner: &mut HashMap<u32, Owner>, root: u32, who: Owner, barriers: &HashSet<u32>| {
        let mut stack = vec![root];
        while let Some(pid) = stack.pop() {
            if owner.contains_key(&pid) || (pid != root && barriers.contains(&pid)) || !by_pid.contains_key(&pid) {
                continue;
            }
            owner.insert(pid, who.clone());
            stack.extend(children.get(&pid).into_iter().flatten().copied());
        }
    };
    let agent_barriers: HashSet<u32> = shell_pids.union(&desktop_roots).copied().chain([daemon_pid]).collect();

    // A harness pid several threads claim is one shared server. One thread can
    // claim it twice (a live and a retained session); that is not sharing.
    let mut claims: HashMap<u32, HashSet<ThreadId>> = HashMap::new();
    for (thread_id, pid) in harness {
        claims.entry(*pid).or_default().insert(*thread_id);
    }
    for (pid, thread_ids) in &claims {
        if thread_ids.len() > 1 {
            let provider = thread_ids.iter().find_map(|id| threads.get(id)).map(|meta| meta.provider);
            if let Some(provider) = provider {
                charge(&mut owner, *pid, Owner::Shared(provider), &agent_barriers);
            }
        }
    }
    for (thread_id, pid) in harness {
        if claims.get(pid).is_some_and(|ids| ids.len() == 1) {
            charge(&mut owner, *pid, Owner::Agent(*thread_id), &agent_barriers);
        }
    }
    let terminal_barriers: HashSet<u32> = harness_pids.union(&desktop_roots).copied().chain([daemon_pid]).collect();
    for pid in shells {
        charge(&mut owner, *pid, Owner::Terminal, &terminal_barriers);
    }
    // What an agent started that outlived its harness or left its tree still
    // carries the thread's marker.
    for proc in procs {
        if owner.contains_key(&proc.pid) || desktop_roots.contains(&proc.pid) || proc.pid == daemon_pid {
            continue;
        }
        let Some(marker) = &proc.marker else { continue };
        let who = match marker.parse::<ThreadId>() {
            Ok(thread_id) if threads.contains_key(&thread_id) => Owner::Agent(thread_id),
            Ok(_) => Owner::OtherAgents,
            Err(_) => continue,
        };
        charge(&mut owner, proc.pid, who, &agent_barriers);
    }
    let shell_barriers: HashSet<u32> = harness_pids.union(&shell_pids).copied().chain([daemon_pid]).collect();
    for pid in &desktop_roots {
        charge(&mut owner, *pid, Owner::Desktop, &shell_barriers);
    }
    let daemon_barriers: HashSet<u32> = harness_pids.iter().chain(&shell_pids).chain(&desktop_roots).copied().collect();
    charge(&mut owner, daemon_pid, Owner::Daemon, &daemon_barriers);

    let mut breakdown = Breakdown {
        desktop_bytes: 0,
        daemon_bytes: 0,
        agents_bytes: 0,
        terminals_bytes: 0,
        contributors: Vec::new(),
        contributor_projects: Vec::new(),
    };
    let mut per_owner: HashMap<Owner, (u64, u32)> = HashMap::new();
    for (pid, who) in &owner {
        let bytes = by_pid.get(pid).map_or(0, |proc| proc.memory_bytes);
        match who {
            Owner::Desktop => breakdown.desktop_bytes += bytes,
            Owner::Daemon => breakdown.daemon_bytes += bytes,
            Owner::Terminal => breakdown.terminals_bytes += bytes,
            Owner::Agent(_) | Owner::Shared(_) | Owner::OtherAgents => {
                breakdown.agents_bytes += bytes;
                let entry = per_owner.entry(who.clone()).or_default();
                entry.0 += bytes;
                entry.1 += 1;
            }
        }
    }
    let mut contributors: Vec<(MemoryContributor, Option<ProjectId>)> = per_owner
        .into_iter()
        .map(|(who, (bytes, processes))| {
            let (thread_id, title, provider, shared, project) = match who {
                Owner::Agent(thread_id) => {
                    let meta = threads.get(&thread_id);
                    (
                        Some(thread_id),
                        meta.map(|meta| meta.title.clone()),
                        meta.map(|meta| meta.provider),
                        false,
                        meta.map(|meta| meta.project_id),
                    )
                }
                Owner::Shared(provider) => (None, None, Some(provider), true, None),
                _ => (None, None, None, false, None),
            };
            (MemoryContributor { thread_id, title, provider, shared, bytes, processes }, project)
        })
        .collect();
    contributors.sort_by_key(|(contributor, _)| std::cmp::Reverse(contributor.bytes));
    contributors.truncate(MAX_CONTRIBUTORS);
    (breakdown.contributors, breakdown.contributor_projects) = contributors.into_iter().unzip();
    breakdown
}

/// The breakdown as `principal` may see it: a contributor from a project the
/// caller cannot read loses its thread and title and merges into the unnamed
/// remainder, so totals stay honest without naming other people's threads.
fn visible(breakdown: &Breakdown, principal: &Principal) -> Vec<MemoryContributor> {
    let mut out: Vec<MemoryContributor> = Vec::new();
    let mut unnamed: Option<MemoryContributor> = None;
    for (contributor, project) in breakdown.contributors.iter().zip(&breakdown.contributor_projects) {
        let named = match project {
            Some(project_id) => principal.allows_project(*project_id),
            // Shared and unnamed rows carry no thread; a thread without a
            // project here is one the caller may not be able to read.
            None => contributor.thread_id.is_none() || principal.allowed_projects.is_none(),
        };
        if named {
            out.push(contributor.clone());
        } else {
            let entry = unnamed.get_or_insert(MemoryContributor {
                thread_id: None,
                title: None,
                provider: None,
                shared: false,
                bytes: 0,
                processes: 0,
            });
            entry.bytes += contributor.bytes;
            entry.processes += contributor.processes;
        }
    }
    out.extend(unnamed);
    out.sort_by_key(|contributor| std::cmp::Reverse(contributor.bytes));
    out
}

#[derive(Default)]
struct State {
    latch: Latch,
    cached: Option<(Instant, Breakdown)>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);

/// The memory report for one `machines.load` reading. `detail` always measures;
/// without it, a normal-pressure machine answers from the pressure level alone.
pub(crate) async fn report(state: &AppState, principal: &Principal, memory_total_bytes: u64, detail: bool) -> MachineMemory {
    let pressure = pressure();
    let threshold = threshold_bytes(memory_total_bytes);
    let showing = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).latch.showing;
    if !detail && !elevated(pressure) && !showing {
        return MachineMemory {
            pressure,
            warning: false,
            threshold_bytes: threshold,
            total_bytes: None,
            desktop_bytes: None,
            daemon_bytes: None,
            agents_bytes: None,
            terminals_bytes: None,
            contributors: Vec::new(),
        };
    }

    let cached = {
        let state = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.cached.as_ref().filter(|(at, _)| at.elapsed() < CACHE_TTL).map(|(_, breakdown)| breakdown.clone())
    };
    let breakdown = match cached {
        Some(breakdown) => Some(breakdown),
        None => {
            let harness = state.orchestrator.all_harness_pids().await;
            let shells: Vec<u32> = state.terminals.all_shell_pids().into_iter().map(|(_, pid)| pid).collect();
            let threads: HashMap<ThreadId, ThreadMeta> = state
                .store
                .threads_list(None, true)
                .unwrap_or_default()
                .into_iter()
                .map(|thread| {
                    (thread.id, ThreadMeta { title: thread.title, provider: thread.provider.kind, project_id: thread.project_id })
                })
                .collect();
            let measured = tokio::task::spawn_blocking(move || {
                procs::snapshot().map(|procs| aggregate(&procs, std::process::id(), &harness, &shells, &threads))
            })
            .await
            .ok()
            .flatten();
            if let Some(breakdown) = &measured {
                STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).cached = Some((Instant::now(), breakdown.clone()));
            }
            measured
        }
    };

    let Some(breakdown) = breakdown else {
        // No readable process table (Windows): report the pressure, warn never.
        return MachineMemory {
            pressure,
            warning: false,
            threshold_bytes: threshold,
            total_bytes: None,
            desktop_bytes: None,
            daemon_bytes: None,
            agents_bytes: None,
            terminals_bytes: None,
            contributors: Vec::new(),
        };
    };
    let warning = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).latch.step(
        pressure,
        breakdown.total_bytes(),
        threshold,
        Instant::now(),
    );
    MachineMemory {
        pressure,
        warning,
        threshold_bytes: threshold,
        total_bytes: Some(breakdown.total_bytes()),
        desktop_bytes: Some(breakdown.desktop_bytes),
        daemon_bytes: Some(breakdown.daemon_bytes),
        agents_bytes: Some(breakdown.agents_bytes),
        terminals_bytes: Some(breakdown.terminals_bytes),
        contributors: visible(&breakdown, principal),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, memory_bytes: u64, marker: Option<ThreadId>) -> Proc {
        Proc {
            pid,
            ppid,
            pgid: pid,
            start: u64::from(pid),
            name: format!("p{pid}"),
            command: None,
            cwd: None,
            marker: marker.map(|id| id.to_string()),
            environ_read: true,
            memory_bytes,
        }
    }

    fn meta(title: &str, provider: ProviderKind) -> ThreadMeta {
        ThreadMeta { title: title.into(), provider, project_id: ProjectId::now_v7() }
    }

    #[test]
    fn every_process_is_counted_once_and_shared_servers_group_by_provider() {
        let big = ThreadId::now_v7();
        let small = ThreadId::now_v7();
        let shared_a = ThreadId::now_v7();
        let shared_b = ThreadId::now_v7();
        let threads: HashMap<ThreadId, ThreadMeta> = [
            (big, meta("Big refactor", ProviderKind::ClaudeCode)),
            (small, meta("Small fix", ProviderKind::Codex)),
            (shared_a, meta("Shared one", ProviderKind::Opencode)),
            (shared_b, meta("Shared two", ProviderKind::Opencode)),
        ]
        .into();
        let mut desktop = proc(5, 1, 300, None);
        desktop.name = "koko-gpuix".into();
        let procs = vec![
            desktop,                                   // desktop, ancestor of the daemon
            proc(10, 5, 100, None),                    // the daemon
            proc(11, 10, 10, None),                    // a daemon helper
            proc(20, 10, 500, Some(big)),              // big thread's harness
            proc(21, 20, 200, Some(big)),              // its tool
            proc(22, 21, 50, None),                    // a tool that cleared its environment
            proc(30, 1, 400, Some(big)),               // a server it left running, daemonized
            proc(40, 10, 100, Some(small)),            // small thread's harness
            proc(50, 10, 600, Some(shared_a)),         // one server, two threads
            proc(51, 50, 100, None),                   // its worker
            proc(60, 10, 20, Some(big)),               // a terminal shell in the big thread
            proc(61, 60, 80, Some(big)),               // what runs in it
            proc(70, 1, 999, None),                    // the user's own program: never counted
            proc(80, 1, 70, Some(ThreadId::now_v7())), // a deleted thread's leftover
        ];
        // The big thread claims its harness twice (live and retained); only the
        // two distinct threads on pid 50 make a shared server.
        let harness = vec![(big, 20), (big, 20), (small, 40), (shared_a, 50), (shared_b, 50)];
        let breakdown = aggregate(&procs, 10, &harness, &[60], &threads);
        assert_eq!(breakdown.desktop_bytes, 300);
        assert_eq!(breakdown.daemon_bytes, 110);
        assert_eq!(breakdown.terminals_bytes, 100);
        // Big 500+200+50+400, small 100, shared 600+100, leftover 70.
        assert_eq!(breakdown.agents_bytes, 2020);
        assert_eq!(breakdown.total_bytes(), 2530);
        let named: Vec<(Option<&str>, u64, bool)> =
            breakdown.contributors.iter().map(|c| (c.title.as_deref(), c.bytes, c.shared)).collect();
        assert_eq!(named, vec![(Some("Big refactor"), 1150, false), (None, 700, true), (Some("Small fix"), 100, false), (None, 70, false)]);
        assert_eq!(breakdown.contributors[0].thread_id, Some(big));
        assert_eq!(breakdown.contributors[1].provider, Some(ProviderKind::Opencode));
        assert_eq!(breakdown.contributors[1].thread_id, None);
    }

    #[test]
    fn no_warning_at_normal_pressure_or_below_the_threshold() {
        let threshold = threshold_bytes(16 * GIB);
        assert_eq!(threshold, 16 * GIB / 5);
        assert_eq!(threshold_bytes(8 * GIB), 3 * GIB);
        assert_eq!(threshold_bytes(128 * GIB), 8 * GIB);
        let now = Instant::now();
        let mut latch = Latch::default();
        assert!(!latch.step(MemoryPressure::Normal, threshold * 2, threshold, now));
        assert!(!latch.step(MemoryPressure::Warning, threshold - 1, threshold, now));
        assert!(!latch.step(MemoryPressure::Unknown, threshold * 2, threshold, now));
        assert!(latch.step(MemoryPressure::Warning, threshold, threshold, now));
    }

    #[test]
    fn a_short_dip_does_not_flicker_the_warning_away_but_stopping_an_agent_clears_it() {
        let threshold = 1000;
        let start = Instant::now();
        let mut latch = Latch::default();
        assert!(latch.step(MemoryPressure::Critical, 2000, threshold, start));
        // A dip below the line, then back up: still showing throughout.
        assert!(latch.step(MemoryPressure::Critical, 500, threshold, start + Duration::from_secs(5)));
        assert!(latch.step(MemoryPressure::Critical, 2000, threshold, start + Duration::from_secs(10)));
        // The largest agent stops and stays stopped: clears after the hold.
        assert!(latch.step(MemoryPressure::Warning, 500, threshold, start + Duration::from_secs(15)));
        assert!(latch.step(MemoryPressure::Warning, 500, threshold, start + Duration::from_secs(40)));
        assert!(!latch.step(MemoryPressure::Warning, 500, threshold, start + Duration::from_secs(46)));
        // And normal pressure clears it the same way, once sustained.
        assert!(latch.step(MemoryPressure::Warning, 2000, threshold, start + Duration::from_secs(50)));
        assert!(latch.step(MemoryPressure::Normal, 2000, threshold, start + Duration::from_secs(55)));
        assert!(!latch.step(MemoryPressure::Normal, 2000, threshold, start + Duration::from_secs(86)));
    }
}
