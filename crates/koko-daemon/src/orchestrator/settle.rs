//! What the cleanup of a settled thread (`crate::settle`) needs from the orchestrator: the harness processes that
//! stop with a session, whether a thread is busy, and which threads were archived.

use koko_protocol::ThreadId;

use super::Orchestrator;

impl Orchestrator {
    /// The harness processes of a thread's live and retained sessions.
    pub(crate) async fn harness_pids(&self, thread_id: ThreadId) -> Vec<u32> {
        let mut pids: Vec<u32> = self.inner.sessions.lock().await.get(&thread_id).and_then(|live| live.session.pid()).into_iter().collect();
        pids.extend(
            self.inner
                .retained_sessions
                .lock()
                .await
                .iter()
                .filter(|((id, _), _)| *id == thread_id)
                .filter_map(|(_, (_, live))| live.session.pid()),
        );
        pids
    }

    /// Every live and retained session's harness process, with its thread. The
    /// same pid under two threads is a server they share.
    pub(crate) async fn all_harness_pids(&self) -> Vec<(ThreadId, u32)> {
        let mut pids: Vec<(ThreadId, u32)> = self
            .inner
            .sessions
            .lock()
            .await
            .iter()
            .filter_map(|(thread_id, live)| live.session.pid().map(|pid| (*thread_id, pid)))
            .collect();
        pids.extend(
            self.inner
                .retained_sessions
                .lock()
                .await
                .iter()
                .filter_map(|((thread_id, _), (_, live))| live.session.pid().map(|pid| (*thread_id, pid))),
        );
        pids
    }

    /// Whether the thread's live session has work: a turn, an approval or provider background work.
    pub(crate) async fn thread_busy(&self, thread_id: ThreadId) -> bool {
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        match live {
            // A degraded event pump is not quiet (#149): its silence is
            // Koko failing to record the provider, so cleanup must not
            // settle the thread as if the provider had gone idle.
            Some(live) if live.pump_health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).snapshot().blocks_quiet_settlement() => {
                true
            }
            Some(live) => !self.session_parked(thread_id, &live).await.unwrap_or(false),
            None => false,
        }
    }

    /// Note an archived thread for the cleanup sweep.
    pub(super) fn settled_archive(&self, thread_id: ThreadId) {
        self.inner.settled_archives.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(thread_id);
    }

    /// The threads archived since the last call.
    pub(crate) fn take_settled_archives(&self) -> Vec<ThreadId> {
        std::mem::take(&mut *self.inner.settled_archives.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    }
}
