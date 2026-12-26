//! Ending work a dead host or agent left reading as running.
//!
//! The daemon is the authority clients render from: a subagent row or tool
//! call reads as running only while this daemon has a live agent behind it.
//! Restart reconcile, child settlement, turn settlement and agent exit all
//! close the records they own here, with wording that names which of those
//! happened. A turn that fails (a timeout, an auth error) settles nothing
//! here by itself: its process may still run background children.

use std::collections::HashSet;

use anyhow::Result;
use chrono::Utc;
use koko_protocol::*;
use koko_store::OpenToolCall;

use super::{LiveSession, Orchestrator};

/// The end a restart records for work whose outcome nobody saw.
pub(super) const RESTART_UNKNOWN: &str = "Outcome unknown because the daemon restarted before this work finished.";
/// The tool-call form of [`RESTART_UNKNOWN`].
pub(super) const RESTART_TOOL_UNKNOWN: &str = "Outcome unknown because the daemon restarted before this tool call finished.";
/// The end an agent process exit records while the daemon stays up.
pub(super) const AGENT_EXITED: &str = "The agent exited before finishing this work.";
/// The tool-call form of [`AGENT_EXITED`].
pub(super) const AGENT_EXITED_TOOL: &str = "The agent exited before finishing this tool call.";

struct OpenWorkScan {
    thread: Thread,
    tool_calls: Vec<OpenToolCall>,
    open_turn_id: Option<TurnId>,
    active_tasks: Vec<RuntimeTask>,
}

fn checkpoint_key(thread_id: ThreadId) -> String {
    // v2 is the validation epoch: a v1 checkpoint sealed logs by shape
    // alone, before startup validated that every stored event decodes, so
    // it must not skip the first scan on this build. Bumping the key makes
    // that first start validate every log once, then checkpoint under v2.
    format!("open_work_reconcile:v2:{thread_id}")
}

impl Orchestrator {
    /// The shape a reconcile checkpoint covers: the event log plus the thread
    /// fields a stale record can hide in without an event (a row edited by an
    /// older build, a status that never got its event). Any change to either
    /// invalidates the checkpoint and the log is scanned again.
    fn open_work_fingerprint(&self, thread: &Thread) -> Result<String> {
        let log = self.inner.store.event_log_fingerprint(thread.id)?;
        let subagent = thread
            .subagent
            .as_ref()
            .map(|info| format!("{:?}:{:?}:{:?}:{:?}:{:?}", info.status, info.progress, info.detail, info.result, info.completed_at));
        let delegation = thread.delegation.as_ref().map(|info| format!("{:?}:{:?}:{:?}", info.status, info.error, info.completed_at));
        Ok(format!("{log}|{:?}|{}|{}", thread.status, subagent.as_deref().unwrap_or("-"), delegation.as_deref().unwrap_or("-")))
    }

    /// Record that every current log has been reconciled, so the next start
    /// costs one fingerprint check per unchanged log instead of a scan.
    /// Called at the end of restart recovery, after every pass that appends.
    pub(super) fn checkpoint_open_work(&self, damaged: &HashSet<ThreadId>) -> Result<()> {
        for thread in self.inner.store.threads_list(None, true)? {
            // A damaged thread is never checkpointed: sealing it would skip
            // its scan on the next start and hide the damage for good.
            if damaged.contains(&thread.id) {
                continue;
            }
            let checkpoint = self
                .open_work_fingerprint(&thread)
                .and_then(|fingerprint| self.inner.store.meta_set(&checkpoint_key(thread.id), &fingerprint));
            if let Err(error) = checkpoint {
                tracing::warn!(
                    thread_id = %thread.id,
                    failure = %super::recovery_failure(&error),
                    "could not checkpoint a thread after the restart; it is scanned again next start"
                );
            }
        }
        Ok(())
    }

    /// Close open tool calls on one thread as failed with `wording`.
    /// `root_only` leaves nested subagent calls to the child's own log;
    /// `turn` limits the closure to one turn's calls. `result_unknown`
    /// marks calls whose outcome nobody saw (the agent exited, the daemon
    /// stopped or restarted); a stop the person initiated never marks.
    /// Returns how many closed.
    pub(super) fn close_open_tool_calls(
        &self,
        thread_id: ThreadId,
        turn: Option<TurnId>,
        root_only: bool,
        wording: &str,
        result_unknown: bool,
    ) -> Result<usize> {
        self.close_open_tool_calls_except(thread_id, turn, root_only, wording, result_unknown, &HashSet::new())
    }

    /// [`Self::close_open_tool_calls`], sparing calls that launched work still
    /// running in the background: their result has not been lost, it is late.
    pub(super) fn close_open_tool_calls_except(
        &self,
        thread_id: ThreadId,
        turn: Option<TurnId>,
        root_only: bool,
        wording: &str,
        result_unknown: bool,
        exclude: &HashSet<String>,
    ) -> Result<usize> {
        let open = self.inner.store.open_work(thread_id)?;
        let calls: Vec<_> = open.tool_calls.into_iter().filter(|call| !exclude.contains(&call.id)).collect();
        self.close_tool_calls(thread_id, &calls, turn, root_only, wording, result_unknown)
    }

    /// Close a settling turn's open root tool calls, sparing the calls that
    /// launched background work still running behind this live agent. A
    /// failed turn (timeout, auth) therefore leaves its background children
    /// reading as running, exactly as a completed turn does.
    pub(super) async fn close_turn_tool_calls(
        &self,
        thread_id: ThreadId,
        live: &LiveSession,
        turn_id: TurnId,
        wording: &str,
        result_unknown: bool,
    ) -> Result<usize> {
        let (launch_calls, active_tasks): (HashSet<String>, HashSet<String>) = {
            let tasks = live.tasks.lock().await;
            (
                tasks.values().filter(|task| task.status.is_active()).filter_map(|task| task.tool_call_id.clone()).collect(),
                tasks.values().filter(|task| task.status.is_active()).map(|task| task.id.clone()).collect(),
            )
        };
        let open = self.inner.store.open_work(thread_id)?;
        let calls: Vec<_> = open
            .tool_calls
            .into_iter()
            .filter(|call| !launch_calls.contains(&call.id))
            .filter(|call| call.origin_task_id.as_ref().is_none_or(|task| !active_tasks.contains(task)))
            .collect();
        self.close_tool_calls(thread_id, &calls, Some(turn_id), false, wording, result_unknown)
    }

    fn close_tool_calls(
        &self,
        thread_id: ThreadId,
        calls: &[OpenToolCall],
        turn: Option<TurnId>,
        root_only: bool,
        wording: &str,
        result_unknown: bool,
    ) -> Result<usize> {
        let mut closed = 0;
        for call in calls {
            if root_only && !call.root_origin {
                continue;
            }
            if turn.is_some() && call.turn_id != turn {
                continue;
            }
            self.emit(
                thread_id,
                call.turn_id,
                EventPayload::ToolCallCompleted {
                    tool_call_id: call.id.clone(),
                    output: serde_json::Value::String(wording.to_string()),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: true,
                    result_unknown,
                },
            )?;
            closed += 1;
        }
        Ok(closed)
    }

    fn scan_open_work(&self, mut thread: Thread) -> Result<Option<OpenWorkScan>> {
        // A marked thread revalidates on every start, checkpoint or not:
        // the copy tells the person to update and restart, so a build that
        // can decode the log again must clear the marker and restore the
        // thread instead of leaving it Damaged for good. Idle heals too:
        // unarchiving a marked thread leaves it Idle with the marker, and
        // without this its clean log would checkpoint with the marker
        // stuck on. A running thread keeps its own pass.
        if thread.problem == Some(ThreadProblem::StoredEventUnreadable)
            && matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed | ThreadStatus::Archived)
        {
            self.inner.store.thread_events_readable(thread.id)?;
            self.inner.store.thread_clear_problem(thread.id)?;
            thread.problem = None;
            if thread.status == ThreadStatus::Failed {
                thread.status = ThreadStatus::Idle;
            }
        }
        let fingerprint = self.open_work_fingerprint(&thread)?;
        if self.inner.store.meta_get(&checkpoint_key(thread.id))?.as_deref() == Some(fingerprint.as_str()) {
            return Ok(None);
        }
        // Running and record threads get a full log read in their own
        // recovery pass. Every other thread is checked here, so an idle
        // or archived damaged log is marked instead of warning forever.
        if !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) && thread.inbound.is_none() {
            self.inner.store.thread_events_readable(thread.id)?;
        }
        let open = self.inner.store.open_work(thread.id)?;
        // A subagent thread's log also carries its own children's launch
        // rows; those settle here too, without syncing a child twice.
        let active_tasks =
            self.inner.store.runtime_tasks_for_thread(thread.id)?.into_iter().filter(|task| task.status.is_active()).collect();
        Ok(Some(OpenWorkScan { thread, tool_calls: open.tool_calls, open_turn_id: open.open_turn_id, active_tasks }))
    }

    /// Restart reconcile for subagent rows, runtime tasks and tool calls.
    ///
    /// Nothing is retried or relaunched. Work owned by another machine is not
    /// in this store as a live record (a delegated child here is this
    /// machine's to end; a record thread only mirrors forwarded calls, whose
    /// outcome is likewise unknown). Logs whose checkpoint still matches are
    /// skipped after the fingerprint check.
    pub(super) async fn reconcile_open_work_after_restart(&self, damaged: &mut HashSet<ThreadId>) -> Result<()> {
        let mut scans = Vec::new();
        for thread in self.inner.store.threads_list(None, true)? {
            // The scan marks decode damage itself: an idle damaged thread
            // is in no later pass, and marking is idempotent for the
            // running and record threads those passes revisit.
            match self.scan_open_work(thread.clone()) {
                Ok(Some(scan)) => scans.push(scan),
                Ok(None) => {}
                Err(error) => self.isolate_recovery_failure(damaged, &thread, &error),
            }
        }

        // Tool calls first, in every log, so a child's calls close before its
        // turn ends and a root's nested copies close before the task row does.
        for scan in &scans {
            if scan.thread.status != ThreadStatus::Archived {
                self.close_tool_calls(scan.thread.id, &scan.tool_calls, None, false, RESTART_TOOL_UNKNOWN, true)?;
            }
        }

        // Runtime tasks: the idle end that says the outcome is unknown.
        let mut synced_children = HashSet::new();
        for scan in &scans {
            let mut checkpoint_turns = HashSet::new();
            for mut task in scan.active_tasks.clone() {
                task.status = RuntimeTaskStatus::Interrupted;
                task.detail = Some(RESTART_UNKNOWN.into());
                task.capabilities = RuntimeTaskCapabilities::default();
                task.updated_at = Utc::now();
                task.completed_at = Some(task.updated_at);
                checkpoint_turns.insert(task.origin_turn_id);
                self.emit(scan.thread.id, Some(task.origin_turn_id), EventPayload::RuntimeTaskCompleted { task: task.clone() })?;
                if task.kind == RuntimeTaskKind::Agent
                    && let Ok(Some(child)) = self.inner.store.subagent_thread_find(scan.thread.id, &task.id)
                {
                    synced_children.insert(child.id);
                }
                if scan.thread.subagent.is_none()
                    && let Err(error) = self.subagent_sync(scan.thread.id, &task, None)
                {
                    tracing::warn!(thread_id = %scan.thread.id, task_id = %task.id, %error, "could not settle the subagent thread");
                }
            }
            for turn_id in checkpoint_turns {
                if self.inner.store.checkpoint_get(scan.thread.id, turn_id)?.is_some_and(|checkpoint| checkpoint.after.is_none()) {
                    self.checkpoint(&scan.thread, turn_id, "after").await;
                }
            }
        }

        // Subagent records no task settled: the task row is gone or already
        // terminal, but the record still claims live progress, or the thread
        // still reads as running. End it as unknown, never as a guessed
        // failure, and clear the live progress line.
        for scan in &scans {
            if synced_children.contains(&scan.thread.id) {
                continue;
            }
            let Some(info) = scan.thread.subagent.clone() else { continue };
            let stale = info.status.is_active()
                || info.progress.is_some()
                || matches!(scan.thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
            if !stale {
                continue;
            }
            let mut thread = self.inner.store.thread_get(scan.thread.id)?.unwrap_or_else(|| scan.thread.clone());
            let Some(current) = thread.subagent.as_mut() else { continue };
            if current.status.is_active() {
                current.status = RuntimeTaskStatus::Interrupted;
                current.detail = Some(RESTART_UNKNOWN.into());
                current.result = Some(RESTART_UNKNOWN.into());
                current.completed_at = Some(Utc::now());
                current.capabilities = RuntimeTaskCapabilities::default();
            }
            current.progress = None;
            if thread.status != ThreadStatus::Archived {
                thread.status = match current.status {
                    RuntimeTaskStatus::Failed => ThreadStatus::Failed,
                    _ => ThreadStatus::Idle,
                };
            }
            self.fail_subagent_messages(thread.id, "Not delivered — subagent finished.")?;
            if let Some(turn_id) = scan.open_turn_id {
                self.emit(
                    thread.id,
                    Some(turn_id),
                    EventPayload::TurnCompleted {
                        stop_reason: StopReason::Interrupted,
                        usage: Usage::default(),
                        cost_usd: None,
                        duration_ms: 0,
                        terminal_message_id: None,
                        quiet: false,
                    },
                )?;
            }
            self.update_thread(thread)?;
        }
        Ok(())
    }
}
