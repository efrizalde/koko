//! A turn whose own stored Claude Code login token expired (#107).
//!
//! The turn stays open while Claude Code refreshes its login through its own
//! auth-status path (`koko_drivers::login_refresh`, under a lock shared by
//! every recovery for the account). When the stored login is fresh again the
//! same turn is re-prompted in place once, with a notice in the transcript;
//! real input that arrived during the wait is sent instead of the synthetic
//! continuation. The failed attempt's usage and cost ride in the turn's
//! `pending_completion`, so they settle exactly once with whatever ends the
//! turn: the continuation, a second failure, Stop during the wait, or the
//! daemon shutting down or an external signal stopping the provider. Input
//! held during the wait is never lost when the turn does not continue: it
//! queues for the next turn, paused by the stopped or failed turn's hold.
//! The wait itself is shared with the network-edge retry (`network_edge.rs`),
//! so Stop, held input and a provider exit settle either wait the same way.
//! Recovery is attempted at most once per turn, never for a subagent thread
//! or a Koko-internal turn, and never for a login another machine lent
//! (`login_borrow.rs` owns those).

use super::*;
use koko_drivers::login_refresh::{LoginRefresh, has_direct_credential, is_recovery_candidate, refresh_claude_login};

/// The continuation sent when no real input arrived during the wait.
const CONTINUATION: &str = "Your previous request failed because the login token had expired, before any response arrived. \
The login has been refreshed. Carry on from where you left off.";

/// A turn waiting for its login to be refreshed. Held in `ActiveTurn` while
/// the refresh runs; whoever takes it first (the refresh finishing, or Stop)
/// settles what happens next, so the turn is continued or ended exactly once.
pub(super) struct LoginRecoveryWait {
    /// The failure that started the wait, reported as-is if recovery fails.
    pub(super) error: String,
    pub(super) problem: Option<koko_protocol::rpc::Problem>,
    /// `Some(attempt)` when this wait is a network-edge retry (`network_edge.rs`)
    /// rather than a login refresh: the attempt about to be sent, 1-based.
    pub(super) network_edge_attempt: Option<u8>,
    /// Input that arrived during the wait: (id, as written, as sent to the
    /// provider). Sent in place of the synthetic continuation, in order.
    pub(super) user_messages: Vec<(MessageId, UserMessage, UserMessage)>,
}

impl Orchestrator {
    /// A Claude Code turn failed. When it may be an expired stored login,
    /// hold the turn open and refresh the login in the background; the turn
    /// then continues in place or fails with the retained error. Returns
    /// whether the failure was taken over. Call while holding `live.turn`.
    pub(super) fn plan_expired_login_recovery(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn: &mut ActiveTurn,
        error: &str,
        problem: &Option<koko_protocol::rpc::Problem>,
        accounting: &Option<Box<koko_drivers::TurnAccounting>>,
    ) -> bool {
        if turn.provider != ProviderKind::ClaudeCode
            || turn.internal.is_some()
            || turn.login_recovery_attempted
            || turn.login_recovery.is_some()
            || live.is_released()
        {
            return false;
        }
        let signed_out = problem.as_ref().map(|problem| problem.kind == koko_protocol::rpc::ProblemKind::SignedOut).unwrap_or_else(|| {
            koko_drivers::failure::classify(ProviderKind::ClaudeCode, error)
                .is_some_and(|problem| problem.kind == koko_protocol::rpc::ProblemKind::SignedOut)
        });
        // Revoked, invalid, and other non-expiry failures fail fast here
        // instead of holding the turn open for a refresh that cannot help.
        if !signed_out || !is_recovery_candidate(error) {
            return false;
        }
        let Some(thread) = self.inner.store.thread_get(thread_id).ok().flatten() else { return false };
        // Subagent contexts never retry on their own; the parent turn decides.
        if thread.subagent.is_some() || thread.provider.kind != ProviderKind::ClaudeCode {
            return false;
        }
        // A login another machine lent is recovered by borrowing again, never here.
        if self.login_broker().is_some_and(|broker| broker.binding(thread.provider.kind, &thread.provider.instance).is_some()) {
            return false;
        }
        let Ok(env) = self.account_environment(&thread) else { return false };
        let settings = self.inner.settings.get();
        let binary = settings.providers.get(&ProviderKind::ClaudeCode).and_then(|provider| provider.binary.clone()).map(PathBuf::from);
        let context = koko_drivers::ProbeContext { binary, cwd: Some(PathBuf::from(&thread.cwd)), env };
        if has_direct_credential(&context) {
            return false;
        }
        turn.login_recovery_attempted = true;
        Self::carry_failed_accounting(turn, accounting);
        turn.login_recovery = Some(LoginRecoveryWait {
            error: error.to_string(),
            problem: problem.clone(),
            network_edge_attempt: None,
            user_messages: Vec::new(),
        });
        tracing::info!(%thread_id, turn_id = %turn.id, "the login token may have expired; refreshing it and holding the turn open");
        let (this, live, turn_id, error) = (self.clone(), live.clone(), turn.id, error.to_string());
        tokio::spawn(async move {
            let outcome = refresh_claude_login(&context, &error).await;
            this.finish_login_recovery(thread_id, &live, turn_id, outcome).await;
        });
        true
    }

    /// Carry a failed attempt's accounting in the turn's `pending_completion`,
    /// so it settles exactly once with whatever ends the turn.
    pub(super) fn carry_failed_accounting(turn: &mut ActiveTurn, accounting: &Option<Box<koko_drivers::TurnAccounting>>) {
        if let Some(accounting) = accounting {
            let carried = PendingTurnCompletion {
                stop_reason: StopReason::Completed,
                usage: accounting.usage.clone(),
                // A negative reported cost reads as unreported, as in segment merging.
                cost_usd: accounting.cost_usd.filter(|cost| *cost >= 0.0),
                duration_ms: accounting.duration_ms,
                anchors: TurnAnchors::default(),
                partial: true,
                recorded_usage: Usage::default(),
                recorded_cost_usd: None,
                recorded_duration_ms: 0,
            };
            match turn.pending_completion.as_mut() {
                Some(pending) => {
                    pending.merge(carried.stop_reason, carried.usage, carried.cost_usd, carried.duration_ms, carried.anchors, true)
                }
                None => turn.pending_completion = Some(carried),
            }
        }
    }

    /// The refresh answered. Continue the held turn in place when the login
    /// is fresh; otherwise fail it with the retained error. A wait Stop (or
    /// the process exiting) already claimed settles nothing here.
    async fn finish_login_recovery(&self, thread_id: ThreadId, live: &Arc<LiveSession>, turn_id: TurnId, outcome: LoginRefresh) {
        let wait = {
            let mut turn = live.turn.lock().await;
            match turn.as_mut().filter(|turn| turn.id == turn_id) {
                Some(turn) => turn.login_recovery.take(),
                None => None,
            }
        };
        let Some(wait) = wait else { return };
        if outcome != LoginRefresh::Fresh {
            tracing::info!(%thread_id, %turn_id, ?outcome, "the login was not refreshed; the turn fails as it would have");
            self.fail_login_recovery(thread_id, live, wait).await;
            return;
        }
        self.send_held_continuation(thread_id, live, turn_id, wait, CONTINUATION, Some("Login token had expired; refreshed and continued"))
            .await;
    }

    /// Send a held turn's continuation: real input that arrived during the
    /// wait, in order, or the synthetic `continuation` when none did. The
    /// notice (when given) says the turn continued, so it is emitted only
    /// once the continuation actually went out. A send that fails partway
    /// queues only the held input that never reached the provider, so input
    /// the agent already received is not delivered again as a follow-up, and
    /// the retained failure ends the turn.
    pub(super) async fn send_held_continuation(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        wait: LoginRecoveryWait,
        continuation: &str,
        notice: Option<&str>,
    ) {
        let prompts: Vec<(String, UserMessage)> = if wait.user_messages.is_empty() {
            vec![(Uuid::now_v7().to_string(), UserMessage::text(continuation))]
        } else {
            wait.user_messages.iter().map(|(id, _, provider)| (id.to_string(), provider.clone())).collect()
        };
        for (sent, (message_id, message)) in prompts.into_iter().enumerate() {
            if let Err(error) = live.session.send_message(&message_id, &message).await {
                tracing::warn!(%thread_id, %turn_id, %error, "the held turn's continuation could not be sent");
                // A network-edge send that never went out ends the retries:
                // the retained failure below must not plan another one.
                if wait.network_edge_attempt.is_some() {
                    let mut turn = live.turn.lock().await;
                    if let Some(turn) = turn.as_mut().filter(|turn| turn.id == turn_id) {
                        turn.network_edge_attempts = super::network_edge::MAX_RETRIES;
                    }
                }
                let mut wait = wait;
                wait.user_messages.drain(..sent.min(wait.user_messages.len()));
                self.fail_login_recovery(thread_id, live, wait).await;
                return;
            }
        }
        if let Some(text) = notice {
            let _ = self.emit(
                thread_id,
                Some(turn_id),
                EventPayload::ProviderNotice { level: NoticeLevel::Info, text: text.into(), data: None, problem: None },
            );
        }
    }

    /// Queue real input held during the wait for the next turn, so input
    /// already acknowledged to the user is never lost when the recovery
    /// does not continue this turn.
    pub(super) fn queue_held_input(&self, thread_id: ThreadId, wait: &LoginRecoveryWait) {
        for (id, message, _) in &wait.user_messages {
            let queued = methods::QueuedMessage { id: *id, thread_id, message: message.clone(), paused: false };
            if let Err(error) = self.enqueue(queued) {
                tracing::warn!(%thread_id, %error, "input held during the login refresh could not be queued");
            }
        }
    }

    /// Recovery did not continue the turn: real input held during the wait
    /// queues for the next turn instead of being lost, and the retained
    /// failure ends this one (its accounting settles in the failure path).
    pub(super) async fn fail_login_recovery(&self, thread_id: ThreadId, live: &Arc<LiveSession>, wait: LoginRecoveryWait) {
        self.queue_held_input(thread_id, &wait);
        let _ = self
            .process_driver_event(
                thread_id,
                live,
                DriverEvent::TurnFailed { error: wait.error, problem: wait.problem, accounting: None },
                false,
            )
            .await;
    }

    /// Stop for a thread whose turn waits for its login to refresh: the turn
    /// ends interrupted now, settling the failed attempt's retained usage
    /// and cost, and the refresh finishing later finds nothing to continue.
    /// Input held during the wait queues for the next turn instead of being
    /// lost; the stopped turn's queue hold keeps it paused until resumed,
    /// so Stop still stops. Returns whether Stop is done here.
    pub(super) async fn stop_login_recovery(&self, thread_id: ThreadId) -> bool {
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else { return false };
        let claimed = {
            let mut turn = live.turn.lock().await;
            match turn.as_mut() {
                Some(turn) if turn.login_recovery.is_some() => turn.login_recovery.take().map(|wait| (turn.id, wait)),
                _ => None,
            }
        };
        let Some((turn_id, wait)) = claimed else { return false };
        self.queue_held_input(thread_id, &wait);
        tracing::info!(%thread_id, %turn_id, "stopped a turn waiting for its login to refresh");
        let _ = self
            .process_driver_event(
                thread_id,
                &live,
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Interrupted,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    anchors: TurnAnchors::default(),
                    partial: false,
                },
                false,
            )
            .await;
        true
    }

    /// The provider exited while its turn waited for a login refresh: fail
    /// the turn with the retained error and settle its accounting, instead
    /// of reporting the exit as a new failure.
    pub(super) fn fail_retained_login_recovery(&self, thread_id: ThreadId, turn: &mut ActiveTurn) -> bool {
        let Some(wait) = turn.login_recovery.take() else { return false };
        // Held input was already acknowledged to the user; like the other
        // failure path it queues for the next turn instead of vanishing
        // with the exited provider.
        self.queue_held_input(thread_id, &wait);
        let (usage, cost_usd) = self.record_failed_accounting(thread_id, turn.id, turn.pending_completion.take(), None);
        let _ = self.emit(
            thread_id,
            Some(turn.id),
            EventPayload::TurnFailed { error: wait.error.clone(), problem: wait.problem, usage, cost_usd },
        );
        if let Ok(Some(mut thread)) = self.inner.store.thread_get(thread_id) {
            thread.status = ThreadStatus::Failed;
            let _ = self.update_thread(thread);
        }
        self.delegation_turn_finished(thread_id, turn.id, delegation::TurnOutcome::Failed(wait.error));
        true
    }

    /// The daemon is shutting down, or an external signal stopped the
    /// provider, while its turn waited for a login refresh: claim the wait
    /// so held input queues for the next turn instead of vanishing, and
    /// settle the retained accounting. Returns the figures the interrupted
    /// ending carries, or nothing when no wait was held (the ending then
    /// settles exactly as it does for any other turn). The interrupted
    /// settlement holds the queue, so the queued input waits for resume
    /// instead of firing into the shutdown or the stopped provider.
    pub(super) fn settle_retained_login_wait(&self, thread_id: ThreadId, turn: &mut ActiveTurn) -> (Usage, Option<f64>) {
        let Some(wait) = turn.login_recovery.take() else {
            return (Usage::default(), None);
        };
        self.queue_held_input(thread_id, &wait);
        let (usage, cost_usd) = self.record_failed_accounting(thread_id, turn.id, turn.pending_completion.take(), None);
        (usage.unwrap_or_default(), cost_usd)
    }

    /// Record a failed attempt's usage and cost exactly once, merging what
    /// the turn carried from an earlier attempt with this failure's own.
    /// Returns the figures the failure event carries: the same merged
    /// delta the row records, or nothing when the attempt reported
    /// nothing worth showing (all zero, no cost).
    pub(super) fn record_failed_accounting(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        carried: Option<PendingTurnCompletion>,
        accounting: Option<Box<koko_drivers::TurnAccounting>>,
    ) -> (Option<Usage>, Option<f64>) {
        let mut usage = Usage::default();
        let mut cost_usd = None;
        let mut duration_ms = 0;
        let mut reported = false;
        if let Some(carried) = carried {
            // Only what the row does not already hold: a settled segment
            // recorded its delta when it landed.
            let (delta_usage, delta_cost, delta_duration) = carried.unrecorded();
            usage.add(&delta_usage);
            cost_usd = delta_cost;
            duration_ms = delta_duration;
            reported = true;
        }
        if let Some(accounting) = accounting {
            usage.add(&accounting.usage);
            cost_usd = match (cost_usd, accounting.cost_usd.filter(|cost| *cost >= 0.0)) {
                (Some(left), Some(right)) => Some(left + right),
                (left, right) => left.or(right),
            };
            duration_ms = duration_ms.saturating_add(accounting.duration_ms);
            reported = true;
        }
        if !reported {
            return (None, None);
        }
        // The event carries what was reported; an all-zero usage or a
        // zero cost is nothing reported, not a measurement.
        let shown = ((!usage.is_zero()).then(|| usage.clone()), cost_usd.filter(|cost| *cost > 0.0));
        let Ok(Some(thread)) = self.inner.store.thread_get(thread_id) else { return shown };
        if let Err(error) = self.inner.store.usage_add(&TurnUsageRow {
            turn_id,
            thread_id,
            provider: thread.provider.kind,
            model: thread.model.clone(),
            usage,
            cost_usd,
            duration_ms,
            at: Utc::now(),
            partial: true,
        }) {
            tracing::warn!(%thread_id, %turn_id, %error, "could not record a failed attempt's usage");
        }
        shown
    }
}
