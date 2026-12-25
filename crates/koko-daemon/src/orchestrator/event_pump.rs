//! Isolation boundary for one provider session's event pump (#149).
//!
//! A failed event is quarantined (counted, with its identity and the time
//! kept for forensics, and persisted as a bounded durable record by the
//! caller's quarantine sink) and the pump moves on to later events in
//! order, so one bad write cannot stall or silently swallow the rest of
//! a turn. Any quarantined event moves the pump through an explicit
//! health state machine (`Starting -> Healthy -> Degraded -> Recovering
//! -> Healthy`): it reports degraded while quarantined events are still
//! unrecovered, and returns to healthy only after a clean pass of
//! sustained successes, not one lucky write. The lifetime forensic
//! counters survive recovery. The snapshot is operational
//! evidence for diagnostics, never a provider-availability signal:
//! a degraded pump says Koko's event path is failing, not that the
//! provider is down, and silence from a degraded pump must not be read
//! as the provider going quiet.
//!
//! A panic while handling an event is quarantined the same way, so one
//! malformed event cannot kill the pump task and leave the session
//! looking stuck with its cleanup never run.
//!
//! Write-level retries live in the store's `event_append`, where each
//! attempt is one transaction over the identical payload, so a retried
//! write can neither duplicate nor mutate the event. This module only
//! sees failures that outlived those retries.
//!
//! Streamed text admission is batched here, the one path every provider's
//! events take: a message's first chunk is handled at once, continuations
//! of the same message coalesce within a short bounded window (event-count
//! and byte caps), and any other event (a tool, reasoning, a terminal
//! event, a routing change to another message or origin) flushes pending
//! text before it is handled, so order never changes. Pending text also
//! flushes when the channel closes or the provider exits, so orderly
//! teardown drains it; only an abrupt crash can lose the unadmitted tail
//! of one window.

use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_drivers::DriverEvent;

/// Sustained successes (a clean pass) before a pump with quarantined
/// events is healthy again.
const RECOVER_AFTER: u32 = 3;
/// Bounds for forensic strings kept in the snapshot.
const MAX_IDENTITY_CHARS: usize = 128;
const MAX_ERROR_CHARS: usize = 256;
/// How long continuations of one streamed message may coalesce before the
/// batch is admitted. Short enough that a pause in the stream is not
/// visible, long enough to fold a burst of fragments into one write.
const TEXT_COALESCE_WINDOW: Duration = Duration::from_millis(20);
/// Caps on one coalesced batch, whichever is reached first.
const TEXT_COALESCE_MAX_EVENTS: u32 = 32;
const TEXT_COALESCE_MAX_BYTES: usize = 16 * 1024;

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

/// Forensic counters, read by diagnostics (`diagnostics.unrecognized`
/// carries them as `pumps`) and by the quiet-settlement guards.
#[derive(Debug, Clone)]
pub(crate) struct PumpHealthSnapshot {
    pub state: PumpState,
    pub consecutive_failures: u32,
    /// Events handled successfully since this session's pump started.
    pub accepted: u64,
    /// Events that failed after write retries and were set aside.
    pub quarantined: u64,
    /// Quarantined events not yet cleared by a clean pass. While this is
    /// nonzero the pump reports degraded or recovering, never healthy.
    pub unrecovered_quarantined: u64,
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

    /// Diagnostics order: a pump losing output first, then one still
    /// proving recovery, then pumps with forensic quarantine history.
    pub(super) fn diagnostic_rank(&self, ingress_lost: u64) -> u8 {
        match self.state {
            PumpState::Degraded => 0,
            PumpState::Recovering => 1,
            PumpState::Starting | PumpState::Healthy if self.quarantined > 0 || ingress_lost > 0 => 2,
            PumpState::Starting | PumpState::Healthy => 3,
        }
    }

    pub(super) fn into_protocol(
        self,
        thread_id: koko_protocol::ThreadId,
        thread_title: Option<String>,
        ingress: Option<koko_drivers::EventIngressSnapshot>,
    ) -> koko_protocol::methods::ProviderPumpHealth {
        let ingress = ingress.unwrap_or_default();
        koko_protocol::methods::ProviderPumpHealth {
            thread_id,
            thread_title,
            state: match self.state {
                PumpState::Starting => koko_protocol::methods::ProviderPumpState::Starting,
                PumpState::Healthy => koko_protocol::methods::ProviderPumpState::Healthy,
                PumpState::Degraded => koko_protocol::methods::ProviderPumpState::Degraded,
                PumpState::Recovering => koko_protocol::methods::ProviderPumpState::Recovering,
            },
            consecutive_failures: self.consecutive_failures,
            accepted: self.accepted,
            quarantined: self.quarantined,
            unrecovered_quarantined: self.unrecovered_quarantined,
            ingress_queued: ingress.queued as u64,
            ingress_queued_bytes: ingress.queued_bytes as u64,
            ingress_accepted: ingress.accepted,
            ingress_coalesced: ingress.coalesced,
            ingress_dropped: ingress.dropped,
            ingress_evicted: ingress.evicted,
            ingress_terminal_overflow: ingress.terminal_overflow,
            last_event_at: self.last_event_at,
            last_error_at: self.last_error_at,
            last_error: self.last_error,
            last_quarantined_id: self.last_quarantined_id,
            last_quarantined_at: self.last_quarantined_at,
        }
    }
}

#[derive(Debug)]
pub(super) struct PumpHealth {
    state: PumpState,
    consecutive_failures: u32,
    consecutive_successes: u32,
    accepted: u64,
    quarantined: u64,
    unrecovered_quarantined: u64,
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
            unrecovered_quarantined: 0,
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
            unrecovered_quarantined: self.unrecovered_quarantined,
            last_event_at: self.last_event_at,
            last_error_at: self.last_error_at,
            last_error: self.last_error.clone(),
            last_quarantined_id: self.last_quarantined_id.clone(),
            last_quarantined_at: self.last_quarantined_at,
        }
    }

    fn record_success(&mut self, now: DateTime<Utc>, count: u32) -> Option<PumpTransition> {
        self.accepted += u64::from(count);
        self.last_event_at = Some(now);
        self.consecutive_failures = 0;
        self.consecutive_successes += count;
        match self.state {
            PumpState::Starting => {
                self.state = PumpState::Healthy;
                None
            }
            PumpState::Degraded if self.consecutive_successes >= RECOVER_AFTER => {
                self.state = PumpState::Healthy;
                self.unrecovered_quarantined = 0;
                Some(PumpTransition::Recovered)
            }
            PumpState::Degraded => {
                self.state = PumpState::Recovering;
                None
            }
            PumpState::Recovering if self.consecutive_successes >= RECOVER_AFTER => {
                self.state = PumpState::Healthy;
                self.unrecovered_quarantined = 0;
                Some(PumpTransition::Recovered)
            }
            PumpState::Healthy | PumpState::Recovering => None,
        }
    }

    /// Quarantine one failed event. The caller continues with later
    /// events; this only records the failure and any transition.
    fn record_failure(&mut self, identity: &str, error: &anyhow::Error, now: DateTime<Utc>, count: u32) -> Option<PumpTransition> {
        self.quarantined += u64::from(count);
        self.unrecovered_quarantined += u64::from(count);
        self.consecutive_failures += count;
        self.consecutive_successes = 0;
        self.last_error_at = Some(now);
        self.last_error = Some(bounded(&format!("{error:#}"), MAX_ERROR_CHARS));
        self.last_quarantined_id = Some(bounded(identity, MAX_IDENTITY_CHARS));
        self.last_quarantined_at = Some(now);
        // Degraded while any quarantined event is unrecovered, including
        // a failure during recovery: the event path is still failing.
        // Only entering degraded is a transition, so a run of failures
        // produces one notice, not one per event.
        let was_degraded = self.state == PumpState::Degraded;
        self.state = PumpState::Degraded;
        if was_degraded { None } else { Some(PumpTransition::Degraded) }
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
    /// The exit code, when the platform reported one: 143 names an
    /// external SIGTERM even when the exit carried no error text (#1083).
    pub exit_code: Option<i32>,
}

/// Continuations of one streamed message waiting out the coalesce window.
struct PendingText {
    event: DriverEvent,
    count: u32,
    bytes: usize,
    deadline: tokio::time::Instant,
}

/// The message a panic carried, for the bounded forensic error. The
/// payload is only read as text; anything else stays unnamed.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> &str {
    if let Some(message) = payload.downcast_ref::<&str>() {
        message
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message
    } else {
        "unknown panic"
    }
}

/// Handle one admitted event (or one coalesced batch of `count` text
/// fragments, written as the single merged delta) and record its health.
/// A panic while handling one event is a failed event, not a dead pump:
/// it is quarantined like a write failure, so a malformed event that
/// trips the handler cannot stall the session or skip its cleanup. The
/// same isolation covers the quarantine sink and the transition notice,
/// which run on this path too.
async fn dispatch<Handle, HandleFuture, Quarantine, QuarantineFuture, OnTransition>(
    health: &Mutex<PumpHealth>,
    handle: &mut Handle,
    quarantine: &mut Quarantine,
    on_transition: &mut OnTransition,
    event: DriverEvent,
    count: u32,
) where
    Handle: FnMut(DriverEvent) -> HandleFuture,
    HandleFuture: Future<Output = Result<()>>,
    Quarantine: FnMut(String, String, u32) -> QuarantineFuture,
    QuarantineFuture: Future<Output = Result<()>>,
    OnTransition: FnMut(PumpTransition),
{
    use futures::FutureExt;

    let identity = event_identity(&event);
    let handled = std::panic::AssertUnwindSafe(handle(event)).catch_unwind().await;
    let outcome = match handled {
        Ok(outcome) => outcome,
        Err(payload) => Err(anyhow::anyhow!("handling the event panicked: {}", panic_message(&*payload))),
    };
    let transition = match outcome {
        Ok(()) => health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record_success(Utc::now(), count),
        Err(error) => {
            tracing::error!(event = %identity, error = %error, "quarantined a provider event that failed to persist");
            // Persist the bounded quarantine record before moving on. The
            // sink retries transient write failures with backoff; if it
            // still fails, the in-memory health record below keeps the
            // failure visible and later events still arrive.
            let recorded = std::panic::AssertUnwindSafe(quarantine(identity.clone(), format!("{error:#}"), count)).catch_unwind().await;
            match recorded {
                Ok(Ok(())) => {}
                Ok(Err(record_error)) => {
                    tracing::error!(
                        event = %identity,
                        error = %record_error,
                        "could not persist the quarantine record for a provider event"
                    );
                }
                Err(payload) => {
                    tracing::error!(
                        event = %identity,
                        error = %panic_message(&*payload),
                        "persisting the quarantine record for a provider event panicked"
                    );
                }
            }
            health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record_failure(&identity, &error, Utc::now(), count)
        }
    };
    if let Some(transition) = transition
        && let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| on_transition(transition)))
    {
        tracing::error!(event = %identity, error = %panic_message(&*payload), "reporting a pump health transition panicked");
    }
}

/// Drain admitted events in order until the provider exits or the
/// channel closes. Each event is handled exactly once: a failure is
/// quarantined in `health` and later events still arrive, in order,
/// without the failed one being replayed. Streamed text continuations
/// may merge into one handled delta (see the module docs); the merged
/// text and its position in the order are unchanged. `Exited` is
/// terminal even when a sender is retained, and dropping the receiver
/// on return releases any publisher still blocked on a full channel
/// instead of hanging it. Events admitted before `Exited` are handled
/// before it, because the channel is ordered.
pub(super) async fn run_event_pump<Handle, HandleFuture, Quarantine, QuarantineFuture, OnTransition>(
    mut events: tokio::sync::mpsc::Receiver<DriverEvent>,
    health: &Mutex<PumpHealth>,
    mut handle: Handle,
    mut quarantine: Quarantine,
    mut on_transition: OnTransition,
) -> PumpExit
where
    Handle: FnMut(DriverEvent) -> HandleFuture,
    HandleFuture: Future<Output = Result<()>>,
    Quarantine: FnMut(String, String, u32) -> QuarantineFuture,
    QuarantineFuture: Future<Output = Result<()>>,
    OnTransition: FnMut(PumpTransition),
{
    let mut exit_error: Option<String> = None;
    let mut exit_code: Option<i32> = None;
    // The message whose first chunk was already handled: its continuations
    // coalesce. Any other event ends the stream and flushes pending text.
    let mut streaming: Option<(String, koko_protocol::EventOrigin)> = None;
    let mut pending: Option<PendingText> = None;
    loop {
        let event = match &pending {
            Some(text) => match tokio::time::timeout_at(text.deadline, events.recv()).await {
                Ok(event) => event,
                Err(_) => {
                    let text = pending.take().expect("pending text timed out");
                    dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
                    continue;
                }
            },
            None => events.recv().await,
        };
        let Some(event) = event else {
            // Orderly teardown: drain admitted text before returning.
            if let Some(text) = pending.take() {
                dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
            }
            break;
        };
        if let DriverEvent::TextDelta { message_id, origin, delta } = &event {
            let key = (message_id.clone(), origin.clone());
            if streaming.as_ref() == Some(&key) {
                let bytes = delta.len();
                match &mut pending {
                    Some(text) if text.count < TEXT_COALESCE_MAX_EVENTS && text.bytes + bytes <= TEXT_COALESCE_MAX_BYTES => {
                        if let DriverEvent::TextDelta { delta: merged, .. } = &mut text.event {
                            merged.push_str(delta);
                        }
                        text.count += 1;
                        text.bytes += bytes;
                        if text.count >= TEXT_COALESCE_MAX_EVENTS || text.bytes >= TEXT_COALESCE_MAX_BYTES {
                            let text = pending.take().expect("pending text reached a cap");
                            dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
                        }
                    }
                    _ => {
                        if let Some(text) = pending.take() {
                            dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
                        }
                        if bytes >= TEXT_COALESCE_MAX_BYTES {
                            dispatch(health, &mut handle, &mut quarantine, &mut on_transition, event, 1).await;
                        } else {
                            pending =
                                Some(PendingText { event, count: 1, bytes, deadline: tokio::time::Instant::now() + TEXT_COALESCE_WINDOW });
                        }
                    }
                }
                continue;
            }
            // A new message's first chunk: pending text of the old one
            // flushes first, then this chunk is handled at once.
            if let Some(text) = pending.take() {
                dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
            }
            streaming = Some(key);
            dispatch(health, &mut handle, &mut quarantine, &mut on_transition, event, 1).await;
            continue;
        }
        // Tools, reasoning, terminal events, and routing changes flush
        // pending text at once, before they are handled themselves.
        if let Some(text) = pending.take() {
            dispatch(health, &mut handle, &mut quarantine, &mut on_transition, text.event, text.count).await;
        }
        streaming = None;
        if let DriverEvent::Exited { code, error } = &event {
            exit_code = *code;
            if let Some(error) = error {
                exit_error = Some(super::exit_detail(*code, error));
            }
        }
        let exited = matches!(event, DriverEvent::Exited { .. });
        dispatch(health, &mut handle, &mut quarantine, &mut on_transition, event, 1).await;
        if exited {
            break;
        }
    }
    PumpExit { exit_error, exit_code }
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
            |_, _, _| async { Ok(()) },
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
        // The first failure degrades, one success only starts recovery, a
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
            |_, _, _| async { Ok(()) },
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
        for index in 0..3 {
            health.record_failure(&format!("text_delta:m{index}"), &anyhow::anyhow!("boom"), now, 1);
        }
        assert_eq!(health.snapshot().state, PumpState::Degraded);
        assert!(health.snapshot().blocks_quiet_settlement());
        health.record_success(now, 1);
        assert_eq!(health.snapshot().state, PumpState::Recovering);
        assert!(health.snapshot().blocks_quiet_settlement());
    }

    #[test]
    fn diagnostics_snapshot_carries_state_counters_and_forensics() {
        let mut health = PumpHealth::default();
        let now = Utc::now();
        health.record_success(now, 2);
        for index in 0..3 {
            health.record_failure(&format!("tool_completed:c{index}"), &anyhow::anyhow!("disk full"), now, 1);
        }
        let snapshot = health.snapshot();
        assert_eq!(snapshot.diagnostic_rank(0), 0, "a pump losing output sorts first");
        let thread_id = uuid::Uuid::new_v4();
        let wire = snapshot.into_protocol(
            thread_id,
            Some("Fix the pump".into()),
            Some(koko_drivers::EventIngressSnapshot {
                queued: 5,
                queued_bytes: 4096,
                accepted: 40,
                coalesced: 6,
                dropped: 2,
                evicted: 1,
                terminal_overflow: 1,
            }),
        );
        assert_eq!(wire.thread_id, thread_id);
        assert_eq!(wire.thread_title.as_deref(), Some("Fix the pump"));
        assert_eq!(wire.state, koko_protocol::methods::ProviderPumpState::Degraded);
        assert_eq!((wire.accepted, wire.quarantined, wire.consecutive_failures), (2, 3, 3));
        assert_eq!(wire.last_quarantined_id.as_deref(), Some("tool_completed:c2"));
        assert_eq!(wire.last_error.as_deref(), Some("disk full"));
        assert_eq!((wire.ingress_queued, wire.ingress_queued_bytes, wire.ingress_accepted, wire.ingress_coalesced), (5, 4096, 40, 6));
        assert_eq!((wire.ingress_dropped, wire.ingress_evicted, wire.ingress_terminal_overflow), (2, 1, 1));
        // Ingress loss alone keeps a healthy pump in the forensic ranks.
        assert_eq!(PumpHealth::default().snapshot().diagnostic_rank(1), 2);
        // A recovered pump keeps its forensic history and outranks a clean one.
        health.record_success(now, 1);
        assert_eq!(health.snapshot().diagnostic_rank(0), 1, "recovering sorts after degraded");
        health.record_success(now, RECOVER_AFTER);
        assert_eq!(health.snapshot().diagnostic_rank(0), 2);
        assert_eq!(PumpHealth::default().snapshot().diagnostic_rank(0), 3);
    }

    #[test]
    fn one_quarantined_event_degrades_until_a_clean_pass() {
        let mut health = PumpHealth::default();
        let now = Utc::now();
        health.record_success(now, 1);
        assert_eq!(health.snapshot().state, PumpState::Healthy);
        let transition = health.record_failure("text_delta:m2", &anyhow::anyhow!("disk full"), now, 1);
        assert_eq!(transition, Some(PumpTransition::Degraded));
        let snapshot = health.snapshot();
        assert_eq!(snapshot.state, PumpState::Degraded);
        assert_eq!(snapshot.unrecovered_quarantined, 1);
        assert!(snapshot.blocks_quiet_settlement());
        // A clean pass is sustained successes, not one lucky write.
        health.record_success(now, 1);
        assert_eq!(health.snapshot().state, PumpState::Recovering);
        assert_eq!(health.snapshot().unrecovered_quarantined, 1);
        let transition = health.record_success(now, RECOVER_AFTER);
        assert_eq!(transition, Some(PumpTransition::Recovered));
        let snapshot = health.snapshot();
        assert_eq!(snapshot.state, PumpState::Healthy);
        assert_eq!(snapshot.unrecovered_quarantined, 0);
        assert_eq!(snapshot.quarantined, 1, "lifetime forensics survive recovery");
    }

    #[tokio::test]
    async fn a_failed_quarantine_record_never_stalls_later_events() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        for (id, delta) in [("m1", "bad"), ("m2", "two"), ("m3", "three"), ("m4", "four")] {
            tx.send(text_delta(id, delta)).await.unwrap();
        }
        drop(tx);

        let seen = handled.clone();
        let sink = recorded.clone();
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
            move |identity, cause, count| {
                let sink = sink.clone();
                async move {
                    sink.lock().unwrap().push((identity, cause, count));
                    anyhow::bail!("injected quarantine write failure")
                }
            },
            |_| {},
        )
        .await;

        assert_eq!(*handled.lock().unwrap(), ["two", "three", "four"], "later events still arrive in order");
        assert_eq!(
            *recorded.lock().unwrap(),
            [("text_delta:m1".to_string(), "injected store failure".to_string(), 1)],
            "the quarantine sink saw the identity, cause and count"
        );
        let health = snapshot(&health);
        assert_eq!(health.quarantined, 1);
        assert_eq!(health.state, PumpState::Healthy, "the clean pass after the failure recovers the pump");
        assert_eq!(health.unrecovered_quarantined, 0);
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
                |_, _, _| async { Ok(()) },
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

    fn describe(event: &DriverEvent) -> String {
        match event {
            DriverEvent::TextDelta { message_id, delta, .. } => format!("text:{message_id}:{delta}"),
            other => event_identity(other),
        }
    }

    #[tokio::test]
    async fn the_first_chunk_is_immediate_and_continuations_coalesce_until_a_flush() {
        let health = Arc::new(Mutex::new(PumpHealth::default()));
        let handled = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        let seen = handled.clone();
        let pump_health = health.clone();
        let pump = tokio::spawn(async move {
            run_event_pump(
                rx,
                &pump_health,
                move |event| {
                    let seen = seen.clone();
                    async move {
                        seen.lock().unwrap().push(describe(&event));
                        Ok(())
                    }
                },
                |_, _, _| async { Ok(()) },
                |_| {},
            )
            .await
        });
        tx.send(text_delta("m1", "first ")).await.unwrap();
        // The first chunk lands without waiting for anything else.
        tokio::time::timeout(Duration::from_secs(5), async {
            while handled.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the first chunk is handled at once");
        assert_eq!(*handled.lock().unwrap(), ["text:m1:first "]);
        // Continuations coalesce into one write; a tool flushes them first.
        for delta in ["a", "b", "c"] {
            tx.send(text_delta("m1", delta)).await.unwrap();
        }
        tx.send(DriverEvent::ToolStarted(koko_protocol::ToolCall {
            id: "call-1".into(),
            name: "bash".into(),
            input: serde_json::Value::Null,
            parent_id: None,
        }))
        .await
        .unwrap();
        // A new message starts immediate again; its continuation flushes on
        // the terminal event, before it.
        tx.send(text_delta("m2", "next ")).await.unwrap();
        tx.send(text_delta("m2", "tail")).await.unwrap();
        tx.send(DriverEvent::Exited { code: Some(0), error: None }).await.unwrap();
        drop(tx);
        pump.await.unwrap();
        assert_eq!(
            *handled.lock().unwrap(),
            ["text:m1:first ", "text:m1:abc", "tool_started:call-1", "text:m2:next ", "text:m2:tail", "exited"]
        );
        let health = snapshot(&health);
        assert_eq!(health.accepted, 8, "every admitted fragment counts, merged or not");
        assert_eq!(health.quarantined, 0);
    }

    #[tokio::test]
    async fn coalescing_flushes_at_the_event_cap_and_on_channel_close() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        tx.send(text_delta("m1", "x")).await.unwrap();
        for _ in 0..TEXT_COALESCE_MAX_EVENTS + 8 {
            tx.send(text_delta("m1", "y")).await.unwrap();
        }
        drop(tx);
        let seen = handled.clone();
        run_event_pump(
            rx,
            &health,
            move |event| {
                let seen = seen.clone();
                async move {
                    seen.lock().unwrap().push(describe(&event));
                    Ok(())
                }
            },
            |_, _, _| async { Ok(()) },
            |_| {},
        )
        .await;
        let handled = handled.lock().unwrap();
        assert_eq!(handled.len(), 3, "first chunk, one capped batch, and the drained remainder: {handled:?}");
        assert_eq!(handled[1].matches('y').count(), TEXT_COALESCE_MAX_EVENTS as usize);
        assert_eq!(handled[2].matches('y').count(), 8, "channel close drains pending text");
    }

    #[tokio::test]
    async fn a_panicking_event_is_quarantined_and_later_events_arrive_in_order() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(Mutex::new(Vec::new()));
        let quarantined = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        for (id, delta) in [("m1", "one"), ("m2", "bad"), ("m3", "three"), ("m4", "four"), ("m5", "five")] {
            tx.send(text_delta(id, delta)).await.unwrap();
        }
        tx.send(DriverEvent::Exited { code: Some(0), error: None }).await.unwrap();
        drop(tx);

        let seen = handled.clone();
        let recorded = quarantined.clone();
        run_event_pump(
            rx,
            &health,
            move |event| {
                let seen = seen.clone();
                async move {
                    if let DriverEvent::TextDelta { delta, .. } = &event {
                        assert_ne!(delta, "bad", "injected handler panic");
                        seen.lock().unwrap().push(delta.clone());
                    }
                    Ok(())
                }
            },
            move |identity, cause, _| {
                let recorded = recorded.clone();
                async move {
                    recorded.lock().unwrap().push((identity, cause));
                    Ok(())
                }
            },
            |_| {},
        )
        .await;

        assert_eq!(*handled.lock().unwrap(), ["one", "three", "four", "five"]);
        let quarantined = quarantined.lock().unwrap();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(quarantined[0].0, "text_delta:m2");
        assert!(quarantined[0].1.contains("injected handler panic"), "{}", quarantined[0].1);
        let health = snapshot(&health);
        assert_eq!(health.state, PumpState::Healthy, "three sustained successes after the panic recover the pump");
        assert_eq!(health.accepted, 5);
        assert_eq!(health.quarantined, 1);
        assert_eq!(health.last_quarantined_id.as_deref(), Some("text_delta:m2"));
    }

    #[tokio::test]
    async fn a_panicking_quarantine_sink_and_notice_do_not_stop_the_pump() {
        let health = Mutex::new(PumpHealth::default());
        let handled = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        for (id, delta) in [("m1", "bad"), ("m2", "two"), ("m3", "three"), ("m4", "four")] {
            tx.send(text_delta(id, delta)).await.unwrap();
        }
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
            |_, _, _| async { panic!("injected quarantine panic") },
            |_| panic!("injected notice panic"),
        )
        .await;

        assert_eq!(*handled.lock().unwrap(), ["two", "three", "four"]);
        let health = snapshot(&health);
        assert_eq!(health.state, PumpState::Healthy);
        assert_eq!(health.quarantined, 1, "the failure stays counted even when its record could not persist");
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
