//! Background work the keep-awake hold covers after a turn settles (#469).
//!
//! The live and retained sessions own the authoritative task state: a stored
//! task with no live session behind it is a record, not work, and must never
//! keep the machine awake. Work whose thread was deleted is excluded for the
//! same reason, even if a session has not noticed yet.

use std::collections::HashSet;
use std::sync::Arc;

use koko_protocol::ThreadId;

use super::{LiveSession, Orchestrator};

impl Orchestrator {
    /// How many awaited background tasks are running right now, across live
    /// and retained sessions. A task counts while it is active and the agent
    /// still waits on it: subagents always, processes and monitors only
    /// while they are not detached into the background (a detached command
    /// such as a dev server must not hold the machine awake forever).
    pub(crate) async fn awaited_background_work(&self) -> usize {
        let mut sessions: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        sessions.extend(self.inner.retained_sessions.lock().await.iter().map(|((id, _), (_, live))| (*id, live.clone())));
        let mut seen = HashSet::new();
        let mut count = 0;
        for (thread_id, live) in sessions {
            if live.is_released() || !seen.insert(live.session_instance_id) {
                continue;
            }
            // A deleted thread's work never holds, however stale the session.
            if !matches!(self.inner.store.thread_get(thread_id), Ok(Some(_))) {
                continue;
            }
            count += live.tasks.lock().await.values().filter(|task| crate::keep_awake::task_holds_awake(task)).count();
        }
        count
    }
}
