use std::sync::{LazyLock, Mutex};
use std::time::Instant;

use koko_protocol::MachineLoad;
use sysinfo::{MINIMUM_CPU_UPDATE_INTERVAL, System};

// CPU usage is a delta. Share the baseline across windows, but never share a workspace's volume.
#[derive(Default)]
struct Sample {
    system: System,
    last: Option<Instant>,
    percent: Option<f32>,
}

static SYSTEM: LazyLock<Mutex<Sample>> = LazyLock::new(Mutex::default);

pub(crate) fn sample(cwd: Option<&str>) -> MachineLoad {
    // On Windows statvfs can return the drive's capacity even for a deleted worktree.
    let disk = cwd.filter(|cwd| std::path::Path::new(cwd).is_dir()).and_then(|cwd| fs2::statvfs(cwd).ok());
    let mut state = SYSTEM.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Sample { system, last, percent } = &mut *state;
    if last.is_none_or(|at| at.elapsed() >= MINIMUM_CPU_UPDATE_INTERVAL) {
        system.refresh_cpu_usage();
        system.refresh_memory();
        *percent = last.filter(|at| at.elapsed().as_secs() < 30).map(|_| system.global_cpu_usage());
        *last = Some(Instant::now());
    }
    MachineLoad {
        cpu_percent: *percent,
        cpu_count: system.cpus().len(),
        memory_total_bytes: system.total_memory(),
        memory_available_bytes: system.available_memory(),
        disk_total_bytes: disk.as_ref().map(fs2::FsStats::total_space),
        disk_free_bytes: disk.as_ref().map(fs2::FsStats::available_space),
        // Filled in by the caller (`memory_pressure::report`).
        memory: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_worktree_does_not_hide_machine_memory() {
        let load = sample(Some("missing-worktree/does-not-exist"));
        assert_eq!((load.disk_free_bytes, load.disk_total_bytes), (None, None));
        assert!(load.memory_total_bytes > 0 && load.memory_available_bytes <= load.memory_total_bytes);
    }
}
