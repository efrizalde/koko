//! Isolation boundary for one provider session's event pump (#149).
//!
//! A failed event is quarantined (counted, with its identity and the time
//! kept for forensics) and the pump moves on to later events in order, so
//! one bad write cannot stall or silently swallow the rest of a turn.
//! Repeated failures move the pump through an explicit health state
//! machine (`Starting -> Healthy -> Degraded -> Recovering -> Healthy`);
//! recovery needs sustained successes, not one lucky write, and the
//! forensic counters survive recovery. The snapshot is operational
//! evidence for diagnostics, never a provider-availability signal:
//! a degraded pump says Koko's event path is failing, not that the
//! provider is down, and silence from a degraded pump must not be read
//! as the provider going quiet.
//!
//! Write-level retries live in the store's `event_append`, where each
//! attempt is one transaction over the identical payload, so a retried
//! write can neither duplicate nor mutate the event. This module only
//! sees failures that outlived those retries.

use std::future::Future;
use std::sync::Mutex;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_drivers::DriverEvent;

/// Consecutive quarantined events before the pump reports degraded.
/// One or two bad events are isolated quietly; a run of them is a
/// failing event path the person should see.
const DEGRADED_AFTER: u32 = 3;
/// Sustained successes before a recovering pump is healthy again.
const RECOVER_AFTER: u32 = 3;
/// Bounds for forensic strings kept in the snapshot.
const MAX_IDENTITY_CHARS: usize = 128;
const MAX_ERROR_CHARS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PumpState {
    /// No event has been handled yet.
    Starting,
    Healthy,
    /// A run of events failed; the pump keeps going but output may be missing.
    Degraded,
    /// Events are landing again after degradation, not yet sustained.
    Recovering,
}

/// A health transition the caller may surface. Only entering `Degraded`
/// and returning to `Healthy` from `Recovering` are reported, so a
/// flapping pump produces bounded notices, never one per event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PumpTransition {
    Degraded,
    Recovered,
}

/// Forensic counters are read by diagnostics and tests, not all by
/// production paths yet, hence the dead-code allowance.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct PumpHealthSnapshot {
    pub state: PumpState,
    pub consecutive_failures: u32,
    /// Events handled successfully since this session's pump started.
    pub accepted: u64,
    /// Events that failed after write retries and were set aside.
    pub quarantined: u64,
    pub last_event_at: Option<DateTime<Utc>>,
    pub last_error_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub last_quarantined_id: Option<String>,
    pub last_quarantined_at: Option<DateTime<Utc>>,
}

impl PumpHealthSnapshot {
    /// Whether silence from this pump must not be treated as the
    /// provider going quiet (idle release, stale settlement).
    pub fn blocks_quiet_settlement(&self) -> bool {
        matches!(self.state, PumpState::Degraded | PumpState::Recovering)
    }
}

#[derive(Debug)]
pub(super) struct PumpHealth {
    state: PumpState,
    consecutive_failures: u32,
    consecutive_successes: u32,
    accepted: u64,
    quarantined: u64,
    last_event_at: Option<DateTime<Utc>>,
    last_error_at: Option<DateTime<Utc>>,
    last_error: Option<String>,
    last_quarantined_id: Option<String>,
    last_quarantined_at: Option<DateTime<Utc>>,
}

impl Default for PumpHealth {
    fn default() -> Self {
        Self {
            state: PumpState::Starting,
            consecutive_failures: 0,
            consecutive_successes: 0,
            accepted: 0,
            quarantined: 0,
            last_event_at: None,
            last_error_at: None,
            last_error: None,
            last_quarantined_id: None,
            last_quarantined_at: None,
        }
    }
}

fn bounded(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

impl PumpHealth {
    pub(super) fn snapshot(&self) -> PumpHealthSnapshot {
        PumpHealthSnapshot {
            state: self.state,
            consecutive_failures: self.consecutive_failures,
            accepted: self.accepted,
            quarantined: self.quarantined,
            last_event_at: self.last_event_at,
            last_error_at: self.last_error_at,
            last_error: self.last_error.clone(),
            last_quarantined_id: self.last_quarantined_id.clone(),
            last_quarantined_at: self.last_quarantined_at,
        }
    }

    pub(super) fn record_success(&mut self, now: DateTime<Utc>) -> Option<PumpTransition> {
        self.accepted += 1;
        self.last_event_at = Some(now);
        self.consecutive_failures = 0;
        self.consecutive_successes += 1;
        match self.state {
            PumpState::Starting => {
                self.state = PumpState::Healthy;
                None
            }
            PumpState::Degraded => {
                self.state = PumpState::Recovering;
                None
            }
            PumpState::Recovering if self.consecutive_successes >= RECOVER_AFTER => {
                self.state = PumpState::Healthy;
                Some(PumpTransition::Recovered)
            }
            PumpState::Healthy | PumpState::Recovering => None,
        }
    }

    /// Quarantine one failed event. The caller continues with later
    /// events; this only records the failure and any transition.
    pub(super) fn record_failure(&mut self, identity: &str, error: &anyhow::Error, now: DateTime<Utc>) -> Option<PumpTransition> {
        self.quarantined += 1;
        self.consecutive_failures += 1;
        self.consecutive_successes = 0;
        self.last_error_at = Some(now);
        self.last_error = Some(bounded(&format!("{error:#}"), MAX_ERROR_CHARS));
        self.last_quarantined_id = Some(bounded(identity, MAX_IDENTITY_CHARS));
        self.last_quarantined_at = Some(now);
        match self.state {
            // A failure while recovering is not a fresh blip: the event
            // path is still failing, so go straight back to degraded.
            PumpState::Recovering => {
                self.state = PumpState::Degraded;
                Some(PumpTransition::Degraded)
            }
            PumpState::Starting | PumpState::Healthy if self.consecutive_failures >= DEGRADED_AFTER => {
                self.state = PumpState::Degraded;
                Some(PumpTransition::Degraded)
            }
            PumpState::Starting | PumpState::Healthy | PumpState::Degraded => None,
        }
    }
}

/// A bounded, content-free identity for forensics: the event kind plus
/// the provider id it carries, never payload text.
pub(super) fn event_identity(event: &DriverEvent) -> String {
    let identity = match event {
        DriverEvent::SubagentMessageDelivered { message_id, .. } => format!("subagent_message_delivered:{message_id}"),
        DriverEvent::SteerSettled { steer_id, .. } => format!("steer_settled:{steer_id}"),
        DriverEvent::ResponseStarted => "response_started".into(),
        DriverEvent::ResponseBoundary => "response_boundary".into(),
        DriverEvent::SessionBound { session_id, .. } => format!("session_bound:{session_id}"),
        DriverEvent::TextDelta { message_id, .. } => format!("text_delta:{message_id}"),
        DriverEvent::ImageReceived { id, .. } => format!("image_received:{id}"),
        DriverEvent::ThinkingDelta { message_id, .. } => format!("thinking_delta:{message_id}"),
        DriverEvent::ThinkingCompleted { message_id, .. } => format!("thinking_completed:{message_id}"),
        DriverEvent::AsyncQuestions(request) => format!("async_questions:{}", request.id),
        DriverEvent::MessageCompleted { message_id, .. } => format!("message_completed:{message_id}"),
        DriverEvent::ToolStarted(call) => format!("tool_started:{}", call.id),
        DriverEvent::ToolOutputDelta { tool_call_id, .. } => format!("tool_output_delta:{tool_call_id}"),
        DriverEvent::ToolCompleted { tool_call_id, .. } => format!("tool_completed:{tool_call_id}"),
        DriverEvent::McpAppFound { tool_call_id, .. } => format!("mcp_app_found:{tool_call_id}"),
        DriverEvent::SubagentPrompt { task_id, .. } => format!("subagent_prompt:{task_id}"),
        DriverEvent::SubagentOnly { task_id, event } => format!("subagent_only:{task_id}:{}", event_identity(event)),
        DriverEvent::RuntimeTaskStarted(task) => format!("runtime_task_started:{}", task.id),
        DriverEvent::RuntimeTaskResumed(update) => format!("runtime_task_resumed:{}", update.id),
        DriverEvent::RuntimeTaskUpdated(update) => format!("runtime_task_updated:{}", update.id),
        DriverEvent::RuntimeTaskCompleted(update) => format!("runtime_task_completed:{}", update.id),
        DriverEvent::PermissionRequest { request_id, .. } => format!("permission_request:{request_id}"),
        DriverEvent::PermissionWithdrawn { request_id, .. } => format!("permission_withdrawn:{request_id}"),
        DriverEvent::AppToolRequest { request_id, .. } => format!("app_tool_request:{request_id}"),
        DriverEvent::TurnCompleted { .. } => "turn_completed".into(),
        DriverEvent::TurnFailed { .. } => "turn_failed".into(),
        DriverEvent::SessionMetadata { .. } => "session_metadata".into(),
        DriverEvent::CommandsUpdated(_) => "commands_updated".into(),
        DriverEvent::UsageUpdated(_) => "usage_updated".into(),
        DriverEvent::Notice { .. } => "notice".into(),
        DriverEvent::Exited { .. } => "exited".into(),
    };
    bounded(&identity, MAX_IDENTITY_CHARS)
}

/// Why the provider ended, for a turn it ended in the middle of.
pub(super) struct PumpExit {
    pub exit_error: Option<String>,
}

/// Drain admitted events in order until the provider exits or the
/// channel closes. Each event is handled exactly once: a failure is
/// quarantined in `health` and later events still arrive, in order,
/// without the failed one being replayed. `Exited` is terminal even
/// when a sender is retained, and dropping the receiver on return
/// releases any publisher still blocked on a full channel instead of
/// hanging it. Events admitted before `Exited` are handled before it,
/// because the channel is ordered.
pub(super) async fn run_event_pump<Handle, HandleFuture, OnTransition>(
    mut events: tokio::sync::mpsc::Receiver<DriverEvent>,
    health: &Mutex<PumpHealth>,
    mut handle: Handle,
    mut on_transition: OnTransition,
) -> PumpExit
where
    Handle: FnMut(DriverEvent) -> HandleFuture,
    HandleFuture: Future<Output = Result<()>>,
    OnTransition: FnMut(PumpTransition),
{
    let mut exit_error: Option<String> = None;
    while let Some(event) = events.recv().await {
        if let DriverEvent::Exited { code, error: Some(error) } = &event {
            exit_error = Some(super::exit_detail(*code, error));
        }
        let exited = matches!(event, DriverEvent::Exited { .. });
        let identity = event_identity(&event);
        let transition = match handle(event).await {
            Ok(()) => health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record_success(Utc::now()),
            Err(error) => {
                tracing::error!(event = %identity, error = %error, "quarantined a provider event that failed to persist");
                health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record_failure(&identity, &error, Utc::now())
            }
        };
        if let Some(transition) = transition {
            on_transition(transition);
        }
        if exited {
            break;
        }
    }
    PumpExit { exit_error }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use koko_protocol::EventOrigin;

    use super::*;

    fn text_delta(message_id: &str, delta: &str) -> DriverEvent {
        DriverEvent::TextDelta { message_id: message_id.into(), origin: EventOrigin::Root, delta: delta.into() }
    }

    fn snapshot(health: &Mutex<PumpHealth>) -> PumpHealthSnapshot {
        health.lock().unwrap().snapshot()
    }

    #[tokio::test]
    async fn a_failed_event_is_quarantined_and_later_events_arrive_in_order_without_duplication() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        for (id, delta) in [("m1", "one"), ("m2", "bad"), ("m3", "three"), ("m4", "four")] {
            tx.send(text_delta(id, delta)).await.unwrap();
        }
        tx.send(DriverEvent::Exited { code: Some(0), error: None }).await.unwrap();
        drop(tx);

        let seen = handled.clone();
        run_event_pump(
            rx,
            &health,
            move |event| {
                let seen = seen.clone();
                async move {
                    if let DriverEvent::TextDelta { delta, .. } = &event {
                        if delta == "bad" {
                            anyhow::bail!("injected store failure");
                        }
                        seen.lock().unwrap().push(delta.clone());
                    }
                    Ok(())
                }
            },
            |_| {},
        )
        .await;

        assert_eq!(*handled.lock().unwrap(), ["one", "three", "four"]);
        let health = snapshot(&health);
        assert_eq!(health.state, PumpState::Healthy);
        assert_eq!(health.accepted, 4);
        assert_eq!(health.quarantined, 1);
        assert_eq!(health.last_quarantined_id.as_deref(), Some("text_delta:m2"));
        assert!(health.last_quarantined_at.is_some());
        assert!(health.last_error.as_deref().is_some_and(|error| error.contains("injected store failure")));
    }

    #[tokio::test]
    async fn degraded_is_visible_while_failures_persist_and_clears_after_sustained_recovery() {
        let health = Mutex::new(PumpHealth::default());
        let transitions = Arc::new(Mutex::new(Vec::new()));
        let attempts = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        // Three failures degrade, one success only starts recovery, a
        // failure during recovery degrades again, then three sustained
        // successes recover. Counters keep the whole history.
        let script = [false, false, false, true, false, true, true, true];
        for (index, _) in script.iter().enumerate() {
            tx.send(text_delta(&format!("m{index}"), "x")).await.unwrap();
        }
        drop(tx);

        let counter = attempts.clone();
        let seen_transitions = transitions.clone();
        run_event_pump(
            rx,
            &health,
            move |_| {
                let attempt = counter.fetch_add(1, Ordering::SeqCst);
                async move { if script[attempt] { Ok(()) } else { anyhow::bail!("injected store failure {attempt}") } }
            },
            move |transition| seen_transitions.lock().unwrap().push(transition),
        )
        .await;

        assert_eq!(*transitions.lock().unwrap(), [PumpTransition::Degraded, PumpTransition::Degraded, PumpTransition::Recovered]);
        let health = snapshot(&health);
        assert_eq!(health.state, PumpState::Healthy);
        assert_eq!(health.accepted, 4);
        assert_eq!(health.quarantined, 4);
        assert_eq!(health.consecutive_failures, 0);
        assert!(!health.blocks_quiet_settlement());
    }

    #[test]
    fn degraded_and_recovering_block_quiet_settlement_but_healthy_does_not() {
        let mut health = PumpHealth::default();
        let now = Utc::now();
        assert!(!health.snapshot().blocks_quiet_settlement());
        for index in 0..DEGRADED_AFTER {
            health.record_failure(&format!("text_delta:m{index}"), &anyhow::anyhow!("boom"), now);
        }
        assert_eq!(health.snapshot().state, PumpState::Degraded);
        assert!(health.snapshot().blocks_quiet_settlement());
        health.record_success(now);
        assert_eq!(health.snapshot().state, PumpState::Recovering);
        assert!(health.snapshot().blocks_quiet_settlement());
    }

    #[tokio::test]
    async fn shutdown_drains_admitted_events_and_releases_blocked_publishers() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(AtomicUsize::new(0));
        // Capacity one: the publisher blocks until the pump drains, and
        // the terminal event is admitted only after earlier ones.
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        let publisher = tokio::spawn(async move {
            for index in 0..5 {
                tx.send(text_delta(&format!("m{index}"), "x")).await.unwrap();
            }
            tx.send(DriverEvent::Exited { code: Some(0), error: None }).await.unwrap();
            // The sender stays alive past Exited, like a retained driver
            // handle; the pump must still finish and release it.
            tx
        });
        let counter = handled.clone();
        let exit = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            run_event_pump(
                rx,
                &health,
                move |_| {
                    let counter = counter.clone();
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        Ok(())
                    }
                },
                |_| {},
            ),
        )
        .await
        .expect("pump must drain and finish without hanging");
        assert!(exit.exit_error.is_none());
        assert_eq!(handled.load(Ordering::SeqCst), 6);
        let tx =
            tokio::time::timeout(std::time::Duration::from_secs(5), publisher).await.expect("blocked publisher must be released").unwrap();
        assert!(tx.send(text_delta("late", "x")).await.is_err(), "receiver is gone after shutdown");
    }

    #[test]
    fn event_identity_is_bounded_and_content_free() {
        let long_id = "m".repeat(500);
        let identity = event_identity(&text_delta(&long_id, "secret payload text"));
        assert!(identity.chars().count() <= MAX_IDENTITY_CHARS);
        assert!(!identity.contains("secret"));
        assert_eq!(event_identity(&DriverEvent::ResponseStarted), "response_started");
    }
}
