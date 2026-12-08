//! `koko cleanup`: what a settled thread left running, and worktree build output (issue #297).

use anyhow::Result;
use clap::Subcommand;
use koko_client::Client;
use koko_protocol::methods::*;

#[derive(Subcommand)]
pub enum CleanupCmd {
    /// List the processes and ports a thread started that still run.
    Thread {
        /// A thread id.
        thread: String,
    },
    /// Stop what a thread started: every process, or the ones given with what runs below them.
    Stop {
        /// A thread id.
        thread: String,
        /// Process ids from `koko cleanup thread`. Omit to stop all of them.
        pids: Vec<u32>,
    },
    /// List a project's worktrees.
    Worktrees {
        /// A project id, name or path.
        project: String,
    },
    /// Measure a worktree and its build output.
    Usage {
        /// The worktree's folder.
        path: String,
        /// Measure again instead of using the cached size.
        #[arg(long)]
        refresh: bool,
    },
    /// Remove a worktree's build output: git-ignored folders the project's list names, never source or open files.
    Clean {
        /// The worktree's folder.
        path: String,
    },
}

/// Bytes in the units Finder and Files use (1 kB = 1000 bytes).
pub fn bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["bytes", "kB", "MB", "GB", "TB"];
    let mut value = n as f64;
    let mut unit = 0;
    while value >= 1000.0 && unit + 1 < UNITS.len() {
        value /= 1000.0;
        unit += 1;
    }
    if unit == 0 { format!("{n} bytes") } else { format!("{value:.1} {}", UNITS[unit]) }
}

fn render_cleanup(cleanup: &ThreadCleanup) {
    if cleanup.attribution == ProcessAttribution::Unavailable {
        println!("This computer doesn't let Koko tell which processes a thread started.");
        return;
    }
    if cleanup.processes.is_empty() {
        println!("Nothing this thread started is still running.");
    }
    for process in &cleanup.processes {
        let ports = if process.ports.is_empty() {
            String::new()
        } else {
            format!("  ports {}", process.ports.iter().map(u16::to_string).collect::<Vec<_>>().join(", "))
        };
        let below = if process.children > 0 { format!("  (+{} below)", process.children) } else { String::new() };
        println!("{:>7}  {}{ports}{below}", process.pid, process.command.as_deref().unwrap_or(&process.name));
    }
    if cleanup.may_miss {
        println!("Codex runs commands in its sandbox outside Full access, so this list can miss some.");
    }
}

fn render_usage(usage: &CleanupWorktreeUsage) {
    println!("{}  {} in all, {} build output", usage.path, bytes(usage.total_bytes), bytes(usage.build_output_bytes));
    for folder in &usage.folders {
        println!("  {:>10}  {}", bytes(folder.bytes), folder.path);
    }
}

pub async fn run(client: &Client, cmd: CleanupCmd, json: bool) -> Result<()> {
    match cmd {
        CleanupCmd::Thread { thread } => {
            let cleanup = client.call::<CleanupThread>(CleanupThreadParams { thread_id: thread.parse()? }).await?;
            if json { print(&cleanup) } else { render_cleanup(&cleanup) }
        }
        CleanupCmd::Stop { thread, pids } => {
            let result = client.call::<CleanupThreadStop>(CleanupThreadStopParams { thread_id: thread.parse()?, pids }).await?;
            if json {
                print(&result)
            } else {
                match result.stopped.len() {
                    0 => println!("Nothing was stopped."),
                    1 => println!("Stopped 1 process."),
                    n => println!("Stopped {n} processes."),
                }
                for skipped in &result.skipped {
                    println!("Left {}: {}", skipped.pid, skipped.reason);
                }
                if !result.cleanup.processes.is_empty() {
                    println!("Still running:");
                    render_cleanup(&result.cleanup);
                }
            }
        }
        CleanupCmd::Worktrees { project } => {
            let project_id = crate::resolve_project(client, &project, false).await?;
            let list = client.call::<CleanupWorktrees>(CleanupWorktreesParams { project_id }).await?;
            if json {
                print(&list)
            } else if list.worktrees.is_empty() {
                println!("This project has no worktrees.");
            } else {
                for worktree in &list.worktrees {
                    let owner = worktree.thread_title.as_deref().map(|title| format!("  {title}")).unwrap_or_default();
                    let settled = match worktree.settled {
                        Some(SettledReason::Archived) => "  (archived)",
                        Some(SettledReason::Idle) => "  (settled)",
                        None => "",
                    };
                    println!("{}  {}{owner}{settled}", worktree.path, worktree.branch.as_deref().unwrap_or("detached"));
                }
            }
        }
        CleanupCmd::Usage { path, refresh } => {
            let usage = client.call::<CleanupWorktreeUsageMethod>(CleanupWorktreeUsageParams { path, refresh }).await?;
            if json { print(&usage) } else { render_usage(&usage) }
        }
        CleanupCmd::Clean { path } => {
            let result = client.call::<CleanupWorktreeClean>(CleanupWorktreeCleanParams { path }).await?;
            if json {
                print(&result)
            } else {
                for folder in &result.removed {
                    println!("Removed {} ({})", folder.path, bytes(folder.bytes));
                }
                for skipped in &result.skipped {
                    let why = match skipped.reason {
                        CleanSkipReason::Tracked => "git tracks files in it",
                        CleanSkipReason::NotIgnored => "git doesn't ignore it",
                        CleanSkipReason::InUse => "a running process uses it",
                        CleanSkipReason::Unchecked => "Koko couldn't check which files are open",
                        CleanSkipReason::Failed => "removing it failed",
                    };
                    let detail = skipped.detail.as_deref().map(|detail| format!(" ({detail})")).unwrap_or_default();
                    println!("Kept {}: {why}{detail}", skipped.path);
                }
                let volume =
                    result.volume_freed_bytes.map(|freed| format!("; the disk has {} more free", bytes(freed))).unwrap_or_default();
                println!("Freed {}{volume}.", bytes(result.freed_bytes));
                if result.snapshots_may_hold {
                    println!("APFS snapshots can keep some of it in use until they expire.");
                }
            }
        }
    }
    Ok(())
}

fn print(value: &impl serde::Serialize) {
    match serde_json::to_string_pretty(value) {
        Ok(text) => println!("{text}"),
        Err(error) => eprintln!("{error}"),
    }
}
