//! A provider process whose model catalog is broken or stale.
//!
//! Such a process fails every turn instantly with a model-not-found error,
//! including a manual retry or follow-up that reuses it. The failure is
//! transient: the turn is sent again on a rebuilt process, bounded at the
//! same total attempts as other transient provider start failures
//! (`SPAWN_ATTEMPTS`), on the first turn of a thread as on any other. Once
//! the bound is spent the error surfaces as a choose-another-model card and
//! the broken process is retired, so a manual retry or follow-up rebuilds
//! instead of reusing it. Antigravity runs one process per message, so it
//! never reuses a broken one and keeps its own model-not-found card.

use super::*;

/// Whether this failure is the model-catalog one, from the error text or
/// from a problem a driver already named for it.
pub(super) fn is_catalog_failure(kind: ProviderKind, error: &str, problem: Option<&koko_protocol::rpc::Problem>) -> bool {
    if kind == ProviderKind::Antigravity {
        return false;
    }
    koko_drivers::failure::is_model_catalog_failure(error)
        || problem.is_some_and(|problem| {
            problem.detail.as_deref().is_some_and(koko_drivers::failure::is_model_catalog_failure)
                || (problem.kind == koko_protocol::rpc::ProblemKind::NotFound
                    && problem.subject.as_deref() == Some(koko_drivers::failure::tool_name(kind)))
        })
}

impl Orchestrator {
    /// A turn failed on a broken model catalog: mark the process so nothing
    /// reuses it for a turn, and, while this turn still has rebuilds left,
    /// plan to send the same message to a rebuilt process through the resend
    /// guard (`resend.rs`). Call while holding `live.turn`, then
    /// [`Orchestrator::run_resend`] once it is released. `None`: the turn is
    /// not taken over, and the caller retires the broken process with
    /// [`Orchestrator::retire_catalog_broken`] so the next send rebuilds.
    pub(super) fn plan_catalog_rebuild(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        retiring: bool,
        error: &str,
        problem: Option<&koko_protocol::rpc::Problem>,
    ) -> Option<resend::PlannedResend> {
        let thread = self.inner.store.thread_get(thread_id).ok().flatten()?;
        if !is_catalog_failure(thread.provider.kind, error, problem) {
            return None;
        }
        live.catalog_broken.store(true, Ordering::Relaxed);
        if retiring || live.is_released() || thread.status == ThreadStatus::Archived {
            return None;
        }
        // Total attempts stay at the transient-start bound: the attempt that
        // just failed plus the rebuilds already spent on this turn.
        let rebuilds_key = format!("model_catalog_rebuild:{turn_id}");
        let spent: usize = self.inner.store.meta_get(&rebuilds_key).ok().flatten().and_then(|saved| saved.parse().ok()).unwrap_or(0);
        if spent + 1 >= SPAWN_ATTEMPTS {
            return None;
        }
        let (message_id, mut message) = self.inner.store.turn_started_message(thread_id, turn_id).ok().flatten()?;
        self.inner.store.meta_set(&rebuilds_key, &(spent + 1).to_string()).ok()?;
        // The stored prompt holds large images as references; the agent gets them inline again.
        self.resolve_attachments(&mut message);
        tracing::info!(
            %thread_id,
            %turn_id,
            attempt = spent + 2,
            "the provider's model catalog failed; rebuilding its process and sending the turn again"
        );
        let guard = self.begin_resend(thread_id, turn_id, resend::ResendReason::ModelCatalog);
        Some(resend::PlannedResend { guard, message_id, message, login: None })
    }

    /// The catalog failure stands (rebuilds spent, or the message could not
    /// be sent again): retire the broken process so a manual retry or
    /// follow-up starts a fresh one instead of failing instantly on this
    /// one. Background work keeps it as a retained session, marked broken
    /// so `ensure_session` never hands it a turn again. Call without
    /// holding `live.turn`.
    pub(super) async fn retire_catalog_broken(&self, thread_id: ThreadId, live: &Arc<LiveSession>) {
        live.catalog_broken.store(true, Ordering::Relaxed);
        let identity = self.inner.store.meta_get(&format!("live_identity:{thread_id}")).ok().flatten().unwrap_or_default();
        if let Err(error) = self.retire_or_close_session(thread_id, live.clone(), identity).await {
            tracing::warn!(%thread_id, %error, "retiring a session with a broken model catalog failed");
        }
    }
}
