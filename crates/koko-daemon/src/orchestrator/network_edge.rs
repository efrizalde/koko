//! A Claude Code turn refused by a temporary network-edge challenge.
//!
//! The provider's network edge sometimes answers a healthy request with an
//! HTTP 403 challenge page, which Claude Code reports under an
//! authentication-failed label. The login is fine, so instead of failing the
//! turn as signed out, the turn is held open (the same wait the expired-login
//! recovery uses, `expired_login.rs`) and retried in place up to
//! [`MAX_RETRIES`] times with growing delays, each announced by a notice
//! naming the attempt and the wait. The error never entered the
//! conversation, so a synthetic continuation carries the turn on; real input
//! that arrived during the wait is sent instead, Stop during the wait ends
//! the turn as stopped, and every failed attempt's accounting rides in the
//! turn's `pending_completion` and settles exactly once with its end. Still
//! blocked after the last retry, the turn fails once with the named
//! temporary-block problem and the session is kept, so sending a message
//! continues. Only the narrow labelled shape
//! (`koko_drivers::failure::is_network_edge_auth_failure`) retries: a bare
//! 403 and a real credential failure keep their current handling, and a
//! subagent or Koko-internal turn never retries on its own.

use super::*;
use expired_login::LoginRecoveryWait;

/// How many times a blocked turn retries in place before it fails.
pub(super) const MAX_RETRIES: u8 = 3;

/// The wait before each retry, growing and capped in total (17s), so a
/// challenge that is not clearing delays a real failure by a bounded amount.
#[cfg(not(test))]
const RETRY_DELAYS: [Duration; MAX_RETRIES as usize] = [Duration::from_secs(2), Duration::from_secs(5), Duration::from_secs(10)];
#[cfg(test)]
const RETRY_DELAYS: [Duration; MAX_RETRIES as usize] = [Duration::from_millis(150), Duration::from_millis(200), Duration::from_millis(250)];

/// The continuation sent when no real input arrived during the wait.
const CONTINUATION: &str = "Your previous request was refused by a temporary network block, before any response arrived. \
The block is expected to have cleared. Carry on from where you left off.";

fn delay_words(delay: Duration) -> String {
    if delay.as_secs() >= 1 { format!("{}s", delay.as_secs()) } else { format!("{}ms", delay.as_millis()) }
}

impl Orchestrator {
    /// A Claude Code turn failed. When it is the labelled network-edge
    /// shape and retries remain, hold the turn open and retry it in place
    /// after a growing delay; the turn then continues or, still blocked
    /// after the last retry, fails with the temporary-block problem.
    /// Returns whether the failure was taken over. Call while holding
    /// `live.turn`, before the expired-login and lent-login recoveries,
    /// which must never refresh or re-borrow for a block that is not a
    /// login failure.
    pub(super) fn plan_network_edge_retry(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn: &mut ActiveTurn,
        error: &str,
        accounting: &Option<Box<koko_drivers::TurnAccounting>>,
    ) -> bool {
        if turn.provider != ProviderKind::ClaudeCode
            || turn.internal.is_some()
            || turn.login_recovery.is_some()
            || turn.network_edge_attempts >= MAX_RETRIES
            || live.is_released()
            || !koko_drivers::failure::is_network_edge_auth_failure(error)
        {
            return false;
        }
        let Some(thread) = self.inner.store.thread_get(thread_id).ok().flatten() else { return false };
        // Subagent contexts never retry on their own; the parent turn decides.
        if thread.subagent.is_some() || thread.provider.kind != ProviderKind::ClaudeCode {
            return false;
        }
        turn.network_edge_attempts += 1;
        let attempt = turn.network_edge_attempts;
        // The failed attempt's accounting settles with the turn's end.
        Self::carry_failed_accounting(turn, accounting);
        turn.login_recovery = Some(LoginRecoveryWait {
            error: error.to_string(),
            problem: Some(koko_drivers::failure::network_edge_problem(ProviderKind::ClaudeCode, error)),
            network_edge_attempt: Some(attempt),
            user_messages: Vec::new(),
        });
        let delay = RETRY_DELAYS[(attempt - 1) as usize];
        tracing::info!(%thread_id, turn_id = %turn.id, attempt, ?delay, "a temporary network block refused the turn; holding it open to retry in place");
        let (this, live, turn_id) = (self.clone(), live.clone(), turn.id);
        tokio::spawn(async move {
            // The retry notice names the attempt and the wait. It is emitted
            // only while this wait is still the turn's, so a Stop that
            // claimed the wait first is never followed by a retry notice.
            {
                let turn = live.turn.lock().await;
                let waiting = turn
                    .as_ref()
                    .filter(|turn| turn.id == turn_id)
                    .and_then(|turn| turn.login_recovery.as_ref())
                    .is_some_and(|wait| wait.network_edge_attempt == Some(attempt));
                if !waiting {
                    return;
                }
                let _ = this.emit(
                    thread_id,
                    Some(turn_id),
                    EventPayload::ProviderNotice {
                        level: NoticeLevel::Warning,
                        text: format!("Temporary network block; retrying in {} (attempt {attempt} of {MAX_RETRIES})", delay_words(delay)),
                        data: None,
                        problem: None,
                    },
                );
            }
            tokio::time::sleep(delay).await;
            this.finish_network_edge_retry(thread_id, &live, turn_id).await;
        });
        true
    }

    /// The retry wait elapsed. Continue the held turn in place; a wait Stop
    /// (or the process exiting) already claimed settles nothing here. If
    /// the continuation is refused the same way, the failure re-enters
    /// `plan_network_edge_retry` for the next attempt, or fails the turn
    /// with the temporary-block problem once retries are spent.
    async fn finish_network_edge_retry(&self, thread_id: ThreadId, live: &Arc<LiveSession>, turn_id: TurnId) {
        let wait = {
            let mut turn = live.turn.lock().await;
            match turn.as_mut().filter(|turn| turn.id == turn_id) {
                Some(turn) => turn.login_recovery.take(),
                None => None,
            }
        };
        let Some(wait) = wait else { return };
        self.send_held_continuation(thread_id, live, turn_id, wait, CONTINUATION, None).await;
    }
}
