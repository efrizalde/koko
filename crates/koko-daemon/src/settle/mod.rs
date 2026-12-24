//! Cleaning up after a thread settles (issue #297, item 3; issue #1 for the manual and auto-settle hooks).
//!
//! A thread settles when the person settles it, when the auto-settle setting moves it to Settled, when it is
//! archived, or when it has had no turn for longer than its project's `settle_after` (off by default). The end
//! of a turn never settles one: agents often leave a dev server running on purpose.
//!
//! - `cleanup.thread` lists the processes and ports a settled (or any) thread started (`procs`), and
//!   `cleanup.thread.stop` stops them, all or one with what runs below it. With the project's `stop_on_settle` the
//!   sweep stops them by itself once the thread settles, the way T3 Code stops a thread's actions on settle.
//! - `cleanup.worktrees` lists a project's linked worktrees, `cleanup.worktree.usage` measures one (cached, on the
//!   blocking pool) and `cleanup.worktree.clean` removes its build output (`build_output`), by hand or on archive
//!   with the project's `clean_on_archive`.
//!
//! Idle settling reads its clock from the store (the latest turn), and the sweep records each thread it cleaned up
//! with the turn time it settled at, so a restart neither forgets a due cleanup nor repeats a done one.

pub mod build_output;
pub mod procs;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::methods::{
    CleanupThreadStopResult, CleanupWorktree, CleanupWorktreeCleanResult, CleanupWorktreeUsage, CleanupWorktreesResult, ProcessAttribution,
    SettledReason, StopSkipped, ThreadCleanup, ThreadProcess,
};
use koko_protocol::{PermissionMode, Project, ProjectId, ProviderKind, Thread, ThreadCleanupSettings, ThreadId, ThreadStatus};
use koko_store::SettleRow;

use crate::state::AppState;

pub use procs::THREAD_MARKER;

/// How long a worktree's measured size is answered from the cache.
const USAGE_TTL: Duration = Duration::from_secs(10 * 60);

/// Why `thread` counts as settled now, if it does.
pub fn settled_reason(
    status: ThreadStatus,
    active_at: DateTime<Utc>,
    waiting: bool,
    busy: bool,
    settings: &ThreadCleanupSettings,
    now: DateTime<Utc>,
) -> Option<SettledReason> {
    if status == ThreadStatus::Archived {
        return Some(SettledReason::Archived);
    }
    let after = settings.settle_after.duration()?;
    (matches!(status, ThreadStatus::Idle | ThreadStatus::Failed) && !waiting && !busy && now.signed_duration_since(active_at) >= after)
        .then_some(SettledReason::Idle)
}

fn stopped_key(thread_id: ThreadId) -> String {
    format!("settle_stopped:{thread_id}")
}

/// The cleanup the sweep still owes this settled thread, as the token to record once it is done. A thread in
/// the Settled group (settled by hand or by auto-settle) owes it once per settle, whatever the project's idle
/// cleanup clock says; a quiet scheduled check settling on its own owes nothing. Otherwise the idle clock
/// decides, once per turn time. Pinned, opted-out, waiting and busy threads never owe it.
fn cleanup_due(row: &SettleRow, busy: bool, settings: &ThreadCleanupSettings, done_at: Option<&str>, now: DateTime<Utc>) -> Option<String> {
    if !settings.stop_on_settle || busy || row.waiting || row.pinned || row.keep_out_of_older {
        return None;
    }
    if !matches!(row.status, ThreadStatus::Idle | ThreadStatus::Failed) {
        return None;
    }
    if let Some(settled_at) = row.older_at.filter(|settled_at| !row.quiet_settled && *settled_at >= row.active_at) {
        let token = format!("settled:{}", settled_at.to_rfc3339());
        return (done_at != Some(token.as_str())).then_some(token);
    }
    if settled_reason(row.status, row.active_at, row.waiting, busy, settings, now) == Some(SettledReason::Idle) {
        let token = row.active_at.to_rfc3339();
        return (done_at != Some(token.as_str())).then_some(token);
    }
    None
}

// ---- processes ----

struct Attributed {
    procs: Vec<procs::Proc>,
    pids: HashSet<u32>,
    ports: HashMap<u32, Vec<u16>>,
}

async fn attribute(state: &AppState, thread_id: ThreadId) -> Result<Option<Attributed>> {
    if !procs::SUPPORTED {
        return Ok(None);
    }
    let harness: HashSet<u32> = state.orchestrator.harness_pids(thread_id).await.into_iter().collect();
    let shells: HashSet<u32> = state.terminals.thread_shell_pids(thread_id).into_iter().collect();
    let ports = crate::previews::discovery::listening_ports().await.unwrap_or_default();
    let procs =
        tokio::task::spawn_blocking(procs::snapshot).await?.ok_or_else(|| anyhow!("Koko couldn't read this computer's process list."))?;
    let exclusions = procs::Exclusions { protected: procs::own_lineage(&procs), harness, shells };
    let listening: HashSet<u32> = ports.keys().copied().collect();
    let pids = procs::attributed(&procs, &thread_id.to_string(), &exclusions, &listening);
    Ok(Some(Attributed { procs, pids, ports }))
}

fn listed(attributed: &Attributed) -> Vec<ThreadProcess> {
    procs::outermost(&attributed.procs, &attributed.pids)
        .into_iter()
        .filter_map(|root| {
            let proc = attributed.procs.iter().find(|proc| proc.pid == root)?;
            let below = procs::subtree(&attributed.procs, &attributed.pids, root);
            let mut ports: Vec<u16> = below.iter().flat_map(|pid| attributed.ports.get(pid).into_iter().flatten().copied()).collect();
            ports.sort_unstable();
            ports.dedup();
            Some(ThreadProcess {
                pid: root,
                name: proc.name.clone(),
                command: proc.command.clone(),
                cwd: proc.cwd.clone(),
                ports,
                children: u32::try_from(below.len().saturating_sub(1)).unwrap_or(u32::MAX),
            })
        })
        .collect()
}

fn thread(state: &AppState, thread_id: ThreadId) -> Result<Thread> {
    state.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))
}

async fn settled_now(state: &AppState, thread: &Thread) -> Result<Option<SettledReason>> {
    if thread.status == ThreadStatus::Archived {
        return Ok(Some(SettledReason::Archived));
    }
    let settings = state.settings.get().cleanup_for(&thread.project_id.to_string());
    if settings.settle_after.duration().is_none() {
        return Ok(None);
    }
    let Some(row) = state.store.settle_candidates(&[thread.project_id])?.into_iter().find(|row| row.thread_id == thread.id) else {
        return Ok(None);
    };
    let busy = state.orchestrator.thread_busy(thread.id).await;
    Ok(settled_reason(row.status, row.active_at, row.waiting, busy, &settings, Utc::now()))
}

/// `cleanup.thread`: what a thread started that still runs.
pub async fn thread_cleanup(state: &AppState, thread_id: ThreadId) -> Result<ThreadCleanup> {
    let thread = thread(state, thread_id)?;
    let settled = settled_now(state, &thread).await?;
    let may_miss = thread.provider.kind == ProviderKind::Codex && thread.permission_mode != PermissionMode::FullAccess;
    let Some(attributed) = attribute(state, thread_id).await? else {
        return Ok(ThreadCleanup {
            thread_id,
            settled,
            attribution: ProcessAttribution::Unavailable,
            processes: Vec::new(),
            may_miss: false,
        });
    };
    Ok(ThreadCleanup { thread_id, settled, attribution: ProcessAttribution::Environment, processes: listed(&attributed), may_miss })
}

/// `cleanup.thread.stop`: stop what a thread started, all of it or the given processes with what runs below them.
/// Only processes attributed to this thread right now are ever signalled.
pub async fn stop_thread(state: &AppState, thread_id: ThreadId, pids: &[u32]) -> Result<CleanupThreadStopResult> {
    thread(state, thread_id)?;
    let mut skipped = Vec::new();
    let mut stopped = Vec::new();
    if let Some(attributed) = attribute(state, thread_id).await? {
        let roots = if pids.is_empty() { procs::outermost(&attributed.procs, &attributed.pids) } else { pids.to_vec() };
        let mut targets: Vec<(u32, u64)> = Vec::new();
        for root in roots {
            if !attributed.pids.contains(&root) {
                skipped.push(StopSkipped { pid: root, reason: "This thread didn't start it, or it already stopped.".into() });
                continue;
            }
            for pid in procs::subtree(&attributed.procs, &attributed.pids, root) {
                if let Some(proc) = attributed.procs.iter().find(|proc| proc.pid == pid)
                    && !targets.iter().any(|(seen, _)| *seen == pid)
                {
                    targets.push((pid, proc.start));
                }
            }
        }
        if !targets.is_empty() {
            tracing::info!(%thread_id, count = targets.len(), "stopping what a thread started");
        }
        stopped = procs::stop(&targets).await;
        for (pid, _) in &targets {
            if !stopped.contains(pid) {
                skipped.push(StopSkipped { pid: *pid, reason: "It kept running after it was asked to stop and then killed.".into() });
            }
        }
    }
    let cleanup = thread_cleanup(state, thread_id).await?;
    Ok(CleanupThreadStopResult { stopped, skipped, cleanup })
}

// ---- the sweep ----

/// One pass, from the maintenance sweep: clean up after threads archived since the last pass, and after threads
/// that settled by hand, by auto-settle, or by being idle.
pub async fn sweep(state: &AppState) {
    let settings = state.settings.get();
    for thread_id in state.orchestrator.take_settled_archives() {
        let Ok(Some(thread)) = state.store.thread_get(thread_id) else { continue };
        let cleanup = settings.cleanup_for(&thread.project_id.to_string());
        if cleanup.stop_on_settle
            && let Err(error) = stop_thread(state, thread_id, &[]).await
        {
            tracing::warn!(%thread_id, %error, "could not stop what an archived thread started");
        }
        if cleanup.clean_on_archive {
            clean_thread_worktree(&thread, &cleanup).await;
        }
    }
    let projects: Vec<ProjectId> = settings
        .thread_cleanup
        .iter()
        .filter(|(_, cleanup)| cleanup.stop_on_settle)
        .filter_map(|(id, _)| id.parse().ok())
        .collect();
    let rows = match state.store.settle_candidates(&projects) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "could not read threads that may have settled");
            return;
        }
    };
    let now = Utc::now();
    for row in rows {
        let cleanup = settings.cleanup_for(&row.project_id.to_string());
        let done_at = state.store.meta_get(&stopped_key(row.thread_id)).ok().flatten();
        // Cheap checks first; whether the session is busy only matters for a thread that is otherwise due.
        let Some(token) = cleanup_due(&row, false, &cleanup, done_at.as_deref(), now) else { continue };
        if state.orchestrator.thread_busy(row.thread_id).await {
            continue;
        }
        match stop_thread(state, row.thread_id, &[]).await {
            Ok(result) => {
                if !result.stopped.is_empty() {
                    tracing::info!(thread_id = %row.thread_id, count = result.stopped.len(), "stopped what a settled thread started");
                }
                if let Err(error) = state.store.meta_set(&stopped_key(row.thread_id), &token) {
                    tracing::warn!(%error, "could not record a settled thread's cleanup");
                }
            }
            Err(error) => tracing::warn!(thread_id = %row.thread_id, %error, "could not stop what a settled thread started"),
        }
    }
}

async fn clean_thread_worktree(thread: &Thread, cleanup: &ThreadCleanupSettings) {
    let Some(worktree) = &thread.worktree else { return };
    let path = PathBuf::from(&worktree.path);
    // Group threads keep one worktree per member inside their container.
    let roots: Vec<PathBuf> = if thread.members.is_empty() {
        vec![path]
    } else {
        std::fs::read_dir(&path)
            .map(|entries| entries.flatten().map(|entry| entry.path()).filter(|path| path.join(".git").is_file()).collect())
            .unwrap_or_default()
    };
    for root in roots.into_iter().filter(|root| root.join(".git").is_file()) {
        let names = cleanup.folders();
        let cleaned = tokio::task::spawn_blocking(move || build_output::clean(&root, &names)).await;
        match cleaned {
            Ok(cleaned) => {
                tracing::info!(thread_id = %thread.id, freed = cleaned.freed_bytes, kept = cleaned.skipped.len(), "cleaned an archived thread's build output")
            }
            Err(error) => tracing::warn!(thread_id = %thread.id, %error, "could not clean an archived thread's build output"),
        }
    }
    forget_usage(Path::new(&worktree.path));
}

// ---- worktrees ----

/// `git worktree list` of one repository: each linked worktree's path and branch. The main checkout is left out.
fn linked_worktrees(repo: &Path) -> Vec<(PathBuf, Option<String>)> {
    let Ok(mut command) = koko_git::git_command_std() else { return Vec::new() };
    koko_git::scrub_git_env_std(&mut command);
    let Ok(output) = command.arg("-C").arg(repo).args(["worktree", "list", "--porcelain", "-z"]).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut current: Option<(PathBuf, Option<String>)> = None;
    let mut first = true;
    for field in output.stdout.split(|byte| *byte == 0).map(String::from_utf8_lossy) {
        if field.is_empty() {
            if let Some(entry) = current.take()
                && !std::mem::replace(&mut first, false)
            {
                out.push(entry);
            }
        } else if let Some(path) = field.strip_prefix("worktree ") {
            current = Some((PathBuf::from(path), None));
        } else if let (Some(branch), Some(entry)) = (field.strip_prefix("branch "), current.as_mut()) {
            entry.1 = Some(branch.trim_start_matches("refs/heads/").to_string());
        } else if field == "prunable" || field.starts_with("prunable ") {
            current = None;
        }
    }
    out.into_iter().filter(|(path, _)| path.is_dir()).collect()
}

fn project_repos(project: &Project) -> Vec<PathBuf> {
    let root = PathBuf::from(&project.path);
    if project.members.is_empty() {
        return if project.is_git { vec![root] } else { Vec::new() };
    }
    project.members.iter().map(|member| if member.path == "." { root.clone() } else { root.join(&member.path) }).collect()
}

/// `cleanup.worktrees`: a project's linked worktrees, with the thread in each.
pub async fn worktrees(state: &AppState, project_id: ProjectId) -> Result<CleanupWorktreesResult> {
    let project = state.store.project_get(project_id)?.ok_or_else(|| anyhow!("project not found"))?;
    let repos = project_repos(&project);
    let found = tokio::task::spawn_blocking(move || repos.iter().flat_map(|repo| linked_worktrees(repo)).collect::<Vec<_>>()).await?;
    let threads = state.store.threads_list(Some(project_id), true)?;
    let now = Utc::now();
    let cleanup = state.settings.get().cleanup_for(&project_id.to_string());
    let rows: HashMap<ThreadId, SettleRow> =
        state.store.settle_candidates(&[project_id])?.into_iter().map(|row| (row.thread_id, row)).collect();
    let mut out = Vec::new();
    for (path, branch) in found {
        let owner = threads.iter().filter(|thread| thread.subagent.is_none()).find(|thread| {
            thread.worktree.as_ref().is_some_and(|worktree| {
                let root = Path::new(&worktree.path);
                path == root || path.parent() == Some(root)
            })
        });
        let settled = owner.and_then(|thread| match rows.get(&thread.id) {
            Some(row) => settled_reason(row.status, row.active_at, row.waiting, false, &cleanup, now),
            None => settled_reason(thread.status, thread.updated_at, false, false, &cleanup, now),
        });
        out.push(CleanupWorktree {
            path: path.display().to_string(),
            branch,
            thread_id: owner.map(|thread| thread.id),
            thread_title: owner.map(|thread| thread.title.clone()),
            settled,
        });
    }
    Ok(CleanupWorktreesResult { worktrees: out })
}

/// The project a linked worktree belongs to. Only paths `cleanup.worktrees` lists are ever measured or cleaned.
async fn known_worktree(state: &AppState, path: &str) -> Result<(PathBuf, ProjectId, ThreadCleanupSettings)> {
    let wanted = std::fs::canonicalize(path).map_err(|_| anyhow!("This worktree folder no longer exists."))?;
    let projects = state.store.projects_list()?;
    let settings = state.settings.get();
    let found = tokio::task::spawn_blocking(move || {
        projects.into_iter().find_map(|project| {
            project_repos(&project)
                .iter()
                .flat_map(|repo| linked_worktrees(repo))
                .any(|(linked, _)| std::fs::canonicalize(&linked).is_ok_and(|linked| linked == wanted))
                .then(|| (wanted.clone(), project.id))
        })
    })
    .await?;
    let (root, project_id) = found.ok_or_else(|| anyhow!("Koko only cleans worktrees of your projects, never a main checkout."))?;
    Ok((root, project_id, settings.cleanup_for(&project_id.to_string())))
}

pub(crate) async fn worktree_project(state: &AppState, path: &str) -> Option<ProjectId> {
    known_worktree(state, path).await.ok().map(|(_, project_id, _)| project_id)
}

fn usage_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, CleanupWorktreeUsage)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, CleanupWorktreeUsage)>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn forget_usage(path: &Path) {
    let mut cache = usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.retain(|cached, _| !cached.starts_with(path) && std::fs::canonicalize(path).map_or(true, |path| !cached.starts_with(path)));
}

fn usage_of(root: &Path, measured: build_output::Measured) -> CleanupWorktreeUsage {
    CleanupWorktreeUsage {
        path: root.display().to_string(),
        total_bytes: measured.total_bytes,
        build_output_bytes: measured.folders.iter().map(|folder| folder.bytes).sum(),
        folders: measured.folders,
        measured_at: Utc::now(),
    }
}

/// `cleanup.worktree.usage`: a worktree's size and its build output's, from the cache unless asked to measure again.
pub async fn usage(state: &AppState, path: &str, refresh: bool) -> Result<CleanupWorktreeUsage> {
    let (root, _, cleanup) = known_worktree(state, path).await?;
    if !refresh
        && let Some((at, usage)) = usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&root)
        && at.elapsed() < USAGE_TTL
    {
        return Ok(usage.clone());
    }
    let names = cleanup.folders();
    let measured_root = root.clone();
    let usage = usage_of(&root, tokio::task::spawn_blocking(move || build_output::measure(&measured_root, &names)).await?);
    usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(root, (Instant::now(), usage.clone()));
    Ok(usage)
}

/// `cleanup.worktree.clean`: remove a worktree's build output, keeping everything a guard protects.
pub async fn clean(state: &AppState, path: &str) -> Result<CleanupWorktreeCleanResult> {
    let (root, _, cleanup) = known_worktree(state, path).await?;
    let names = cleanup.folders();
    let cleaned_root = root.clone();
    let (cleaned, measured) = tokio::task::spawn_blocking(move || {
        let cleaned = build_output::clean(&cleaned_root, &names);
        (cleaned, build_output::measure(&cleaned_root, &names))
    })
    .await?;
    let usage = usage_of(&root, measured);
    usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(root.clone(), (Instant::now(), usage.clone()));
    Ok(CleanupWorktreeCleanResult {
        path: root.display().to_string(),
        removed: cleaned.removed,
        skipped: cleaned.skipped,
        freed_bytes: cleaned.freed_bytes,
        volume_freed_bytes: cleaned.volume_freed_bytes,
        snapshots_may_hold: cfg!(target_os = "macos"),
        usage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{ProviderInstance, SettleAfter};
    use koko_store::Store;
    use uuid::Uuid;

    fn settings(after: SettleAfter, stop: bool) -> ThreadCleanupSettings {
        ThreadCleanupSettings { settle_after: after, stop_on_settle: stop, ..Default::default() }
    }

    /// A store file with one project and one idle thread whose last activity was `idle_for` ago.
    fn store_with_idle_thread(path: &Path, idle_for: chrono::Duration) -> (ProjectId, ThreadId) {
        let store = Store::open(path).unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/demo".into(),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "dev server".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now - idle_for,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        store.thread_upsert(&thread).unwrap();
        (project.id, thread.id)
    }

    #[test]
    fn the_idle_settle_clock_follows_the_setting_and_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("koko-settle-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.sqlite");
        let (project, thread) = store_with_idle_thread(&path, chrono::Duration::minutes(45));
        let now = Utc::now();
        let row = |store: &Store| store.settle_candidates(&[project]).unwrap().into_iter().find(|row| row.thread_id == thread).unwrap();

        // A restarted daemon reads the same clock from the store.
        let store = Store::open(&path).unwrap();
        let idle = row(&store);
        assert!(cleanup_due(&idle, false, &settings(SettleAfter::Never, true), None, now).is_none(), "off by default");
        assert!(cleanup_due(&idle, false, &settings(SettleAfter::TwoHours, true), None, now).is_none(), "45 minutes is under two hours");
        assert!(cleanup_due(&idle, false, &settings(SettleAfter::ThirtyMinutes, false), None, now).is_none(), "stopping is its own choice");
        assert!(cleanup_due(&idle, true, &settings(SettleAfter::ThirtyMinutes, true), None, now).is_none(), "a busy session hasn't settled");
        let thirty = settings(SettleAfter::ThirtyMinutes, true);
        assert!(cleanup_due(&idle, false, &thirty, None, now).is_some());

        // The sweep records the settle it handled; after another restart it isn't owed again.
        store.meta_set(&stopped_key(thread), &idle.active_at.to_rfc3339()).unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        let done = store.meta_get(&stopped_key(thread)).unwrap();
        assert!(cleanup_due(&row(&store), false, &thirty, done.as_deref(), now).is_none(), "done once per settle");
        // A newer turn starts the clock again and settles anew.
        let mut later = row(&store);
        later.active_at = now - chrono::Duration::minutes(31);
        assert!(cleanup_due(&later, false, &thirty, done.as_deref(), now).is_some());
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settling_by_hand_owes_the_stop_hook_once_even_with_the_idle_clock_off() {
        let dir = std::env::temp_dir().join(format!("koko-settle-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.sqlite");
        let (project, thread) = store_with_idle_thread(&path, chrono::Duration::minutes(5));
        let store = Store::open(&path).unwrap();
        let now = Utc::now();
        let stop = settings(SettleAfter::Never, true);
        let row = |store: &Store| store.settle_candidates(&[project]).unwrap().into_iter().find(|row| row.thread_id == thread).unwrap();

        assert!(cleanup_due(&row(&store), false, &stop, None, now).is_none(), "not settled yet");
        store.thread_settle_manually(thread, now).unwrap();
        let settled = row(&store);
        let token = cleanup_due(&settled, false, &stop, None, now).expect("a manual settle owes the hook");
        assert!(cleanup_due(&settled, false, &settings(SettleAfter::Never, false), None, now).is_none(), "the hook stays opt-in");
        assert!(cleanup_due(&settled, false, &stop, Some(&token), now).is_none(), "done once per settle");

        // Safeguards and a quiet check owe nothing; settling again after reopening owes it anew.
        for blocked in [
            SettleRow { pinned: true, ..settled.clone() },
            SettleRow { keep_out_of_older: true, ..settled.clone() },
            SettleRow { waiting: true, ..settled.clone() },
            SettleRow { quiet_settled: true, ..settled.clone() },
        ] {
            assert!(cleanup_due(&blocked, false, &stop, None, now).is_none());
        }
        let again = SettleRow { older_at: Some(now + chrono::Duration::minutes(1)), ..settled };
        assert!(cleanup_due(&again, false, &stop, Some(&token), now).is_some(), "a new settle owes another");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn archived_threads_are_settled_whatever_the_setting_and_a_finished_turn_is_not() {
        let now = Utc::now();
        let off = ThreadCleanupSettings::default();
        assert_eq!(settled_reason(ThreadStatus::Archived, now, false, false, &off, now), Some(SettledReason::Archived));
        assert_eq!(settled_reason(ThreadStatus::Idle, now - chrono::Duration::days(9), false, false, &off, now), None);
        let thirty = settings(SettleAfter::ThirtyMinutes, false);
        assert_eq!(settled_reason(ThreadStatus::Idle, now, false, false, &thirty, now), None, "a turn that just ended");
        assert_eq!(settled_reason(ThreadStatus::Running, now - chrono::Duration::hours(1), false, false, &thirty, now), None);
    }
}
