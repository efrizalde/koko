//! Bounded ingress between ACP producers and the daemon's event consumer.
//!
//! Producers (the protocol dispatch handlers, the turn loop, permission cards) admit events
//! synchronously: admission never awaits the downstream consumer, so a stalled consumer cannot
//! stall protocol reads, permission answers, or cancellations. The queue is bounded by both event
//! count and estimated bytes. Terminal lifecycle events (turn completion or failure, session exit,
//! permission requests and withdrawals, tool-call completions, and the other events transcript
//! state cannot lose) have reserved capacity and may evict queued normal events. A normal event
//! that fits neither the budget nor coalescing with a queued one is dropped loudly: one error
//! notice per overflow episode names the backlog and carries the counters, instead of the drop
//! passing silently. A single forwarder task owns the wait on the consumer; when the last
//! producer goes away it drains what was admitted, and when the consumer goes away it releases
//! the queue instead of holding it.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use koko_protocol::NoticeLevel;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};

use crate::DriverEvent;

/// Events the queue holds in total, terminal reserve included.
const TOTAL_EVENTS: usize = 1024;
/// Of [`TOTAL_EVENTS`], the slots only terminal events may use.
const RESERVED_EVENTS: usize = 64;
/// Estimated bytes the queue holds in total, terminal reserve included.
const TOTAL_BYTES: usize = 16 * 1024 * 1024;
/// Of [`TOTAL_BYTES`], the bytes only terminal events may use.
const RESERVED_BYTES: usize = 2 * 1024 * 1024;

/// The queue's budgets. Normal events stop at the total minus the reserve; terminal events may
/// use the whole budget, evicting normal events to fit.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) total_events: usize,
    pub(crate) reserved_events: usize,
    pub(crate) total_bytes: usize,
    pub(crate) reserved_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { total_events: TOTAL_EVENTS, reserved_events: RESERVED_EVENTS, total_bytes: TOTAL_BYTES, reserved_bytes: RESERVED_BYTES }
    }
}

impl Limits {
    fn normal_events(&self) -> usize {
        self.total_events.saturating_sub(self.reserved_events)
    }

    fn normal_bytes(&self) -> usize {
        self.total_bytes.saturating_sub(self.reserved_bytes)
    }
}

/// What admission did with an event. Only terminal overflow is its own outcome: a normal drop is
/// reported through the overflow notice and the counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Admission {
    Accepted,
    /// Folded into a queued event (a newer metadata update, or a delta tail) under pressure.
    Coalesced,
    /// A normal event over budget; counted, and named by the episode's error notice.
    DroppedOverflow,
    /// A terminal event that could not fit even after evicting every normal event, because the
    /// queue already held a full budget of terminal events. Counted and logged; the session is
    /// already failing loudly by then. A lone terminal event larger than the whole byte budget
    /// is still admitted (it is already allocated, and losing it is worse) and reported here too
    /// only through the counters, as an accepted event.
    TerminalOverflow,
}

/// Queue depth and the admission counters, for diagnostics: a stalled consumer (depth at the
/// budget, drops rising) reads differently from a silent agent (depth at zero).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub(crate) queued: usize,
    pub(crate) queued_bytes: usize,
    pub(crate) peak_queued: usize,
    pub(crate) peak_bytes: usize,
    pub(crate) accepted: u64,
    pub(crate) coalesced: u64,
    pub(crate) dropped: u64,
    pub(crate) evicted: u64,
    pub(crate) terminal_overflow: u64,
    pub(crate) overflow_notices: u64,
    /// Queued events released because the consumer went away.
    pub(crate) aborted: u64,
}

impl Snapshot {
    fn data(&self) -> Value {
        json!({
            "queued": self.queued,
            "queuedBytes": self.queued_bytes,
            "peakQueued": self.peak_queued,
            "peakBytes": self.peak_bytes,
            "accepted": self.accepted,
            "coalesced": self.coalesced,
            "dropped": self.dropped,
            "evicted": self.evicted,
            "terminalOverflow": self.terminal_overflow,
        })
    }
}

/// Whether an event may be shed under pressure. Terminal events are the ones transcript and
/// session state cannot lose; everything else is normal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Normal,
    Terminal,
}

fn class(event: &DriverEvent) -> Class {
    match event {
        DriverEvent::TurnCompleted { .. }
        | DriverEvent::TurnFailed { .. }
        | DriverEvent::Exited { .. }
        | DriverEvent::PermissionRequest { .. }
        | DriverEvent::PermissionWithdrawn { .. }
        | DriverEvent::ToolCompleted { .. }
        | DriverEvent::MessageCompleted { .. }
        | DriverEvent::SessionBound { .. }
        | DriverEvent::ResponseStarted
        | DriverEvent::ResponseBoundary
        | DriverEvent::ThinkingCompleted { .. }
        | DriverEvent::SteerSettled { .. }
        | DriverEvent::SubagentMessageDelivered { .. }
        | DriverEvent::RuntimeTaskCompleted(_)
        | DriverEvent::AppToolRequest { .. }
        | DriverEvent::AsyncQuestions(_)
        | DriverEvent::Notice { .. } => Class::Terminal,
        _ => Class::Normal,
    }
}

/// Eviction order among normal events: stale metadata first, then stream deltas and images, then
/// the rest. Lower sheds first; within a rank the oldest sheds first.
fn shed_rank(event: &DriverEvent) -> u8 {
    match event {
        DriverEvent::UsageUpdated(_) | DriverEvent::CommandsUpdated(_) | DriverEvent::SessionMetadata { .. } => 0,
        DriverEvent::TextDelta { .. }
        | DriverEvent::ThinkingDelta { .. }
        | DriverEvent::ToolOutputDelta { .. }
        | DriverEvent::ImageReceived { .. } => 1,
        _ => 2,
    }
}

/// A cheap byte estimate for an event: payload string lengths and JSON value sizes, walked
/// without serializing. It bounds memory, so it errs on the generous side with a per-event base.
fn event_bytes(event: &DriverEvent) -> usize {
    const BASE: usize = 128;
    fn value_bytes(value: &Value) -> usize {
        let mut total = 0usize;
        let mut stack = vec![value];
        while let Some(value) = stack.pop() {
            total += 32;
            match value {
                Value::String(text) => total += text.len(),
                Value::Array(items) => stack.extend(items.iter()),
                Value::Object(map) => {
                    for (key, item) in map {
                        total += key.len();
                        stack.push(item);
                    }
                }
                _ => {}
            }
        }
        total
    }
    fn command_bytes(commands: &[koko_protocol::ProviderCommand]) -> usize {
        commands
            .iter()
            .map(|command| {
                BASE + command.name.len()
                    + command.description.len()
                    + command.aliases.iter().map(|alias| alias.len() + 16).sum::<usize>()
                    + command.source.as_ref().map_or(0, |source| source.len())
                    + command.input_hint.as_ref().map_or(0, |hint| hint.len())
                    + command_bytes(&command.subcommands)
            })
            .sum()
    }
    BASE + match event {
        DriverEvent::TextDelta { message_id, delta, .. } | DriverEvent::ThinkingDelta { message_id, delta, .. } => {
            message_id.len() + delta.len()
        }
        DriverEvent::ImageReceived { id, source, .. } => id.len() + source.len(),
        DriverEvent::MessageCompleted { message_id, text, thinking, .. } => {
            message_id.len() + text.len() + thinking.as_ref().map_or(0, |thinking| thinking.len())
        }
        DriverEvent::ToolStarted(call) => call.id.len() + call.name.len() + value_bytes(&call.input),
        DriverEvent::ToolOutputDelta { tool_call_id, delta } => tool_call_id.len() + delta.len(),
        DriverEvent::ToolCompleted { tool_call_id, output, .. } => tool_call_id.len() + value_bytes(output),
        DriverEvent::PermissionRequest { request_id, tool_name, input, summary, suggestions, .. } => {
            request_id.len() + tool_name.len() + summary.len() + value_bytes(input) + suggestions.iter().map(value_bytes).sum::<usize>()
        }
        DriverEvent::Notice { text, data, .. } => text.len() + data.as_ref().map_or(0, value_bytes),
        DriverEvent::CommandsUpdated(commands) => command_bytes(commands),
        DriverEvent::UsageUpdated(usage) => 256 + usage.limits.as_ref().map_or(0, |limits| limits.len() * 256),
        DriverEvent::TurnFailed { error, .. } => error.len(),
        DriverEvent::Exited { error, .. } => error.as_ref().map_or(0, |error| error.len()),
        DriverEvent::SessionBound { session_id, model } => session_id.len() + model.as_ref().map_or(0, |model| model.len()),
        DriverEvent::SubagentOnly { task_id, event } => task_id.len() + event_bytes(event),
        DriverEvent::SubagentPrompt { task_id, prompt } => task_id.len() + prompt.len(),
        _ => 256,
    }
}

struct Queued {
    event: DriverEvent,
    bytes: usize,
    class: Class,
}

#[derive(Default)]
struct State {
    queue: VecDeque<Queued>,
    bytes: usize,
    /// Live producer handles; at zero the queue is closed and the forwarder drains it.
    producers: usize,
    /// An overflow notice is already queued for the current episode, until the queue drains.
    overflow_open: bool,
    /// A terminal-overflow warning was already logged for the current episode.
    terminal_overflow_open: bool,
    snapshot: Snapshot,
}

struct Inner {
    limits: Limits,
    state: Mutex<State>,
    ready: Notify,
}

impl Inner {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// A producer handle. Cloning registers another producer; dropping the last one closes the queue.
pub(crate) struct Ingress {
    inner: Arc<Inner>,
}

impl Clone for Ingress {
    fn clone(&self) -> Self {
        self.inner.lock().producers += 1;
        Self { inner: self.inner.clone() }
    }
}

impl Drop for Ingress {
    fn drop(&mut self) {
        let closed = {
            let mut state = self.inner.lock();
            state.producers = state.producers.saturating_sub(1);
            state.producers == 0
        };
        if closed {
            self.inner.ready.notify_one();
        }
    }
}

impl Ingress {
    pub(crate) fn new(limits: Limits) -> Self {
        debug_assert!(limits.reserved_events < limits.total_events && limits.reserved_bytes < limits.total_bytes);
        Self { inner: Arc::new(Inner { limits, state: Mutex::new(State { producers: 1, ..State::default() }), ready: Notify::new() }) }
    }

    pub(crate) fn snapshot(&self) -> Snapshot {
        let state = self.inner.lock();
        Snapshot { queued: state.queue.len(), queued_bytes: state.bytes, ..state.snapshot }
    }

    /// Admit an event synchronously. Never awaits the consumer and never blocks on anything but
    /// the queue's own short lock, so callback-style producers (the protocol dispatch handlers)
    /// can call it inline.
    pub(crate) fn emit(&self, event: DriverEvent) -> Admission {
        let admission = {
            let mut state = self.inner.lock();
            admit(&self.inner.limits, &mut state, event, true)
        };
        self.inner.ready.notify_one();
        admission
    }

    /// Spawn the forwarder that drains the queue into the consumer's channel. It is the only
    /// place that waits on the consumer. Shutdown (the last producer dropped) drains admitted
    /// events before the channel closes; a consumer that goes away releases the queued work.
    pub(crate) fn forward(&self, consumer: mpsc::Sender<DriverEvent>) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            loop {
                let notified = inner.ready.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let next = {
                    let mut state = inner.lock();
                    match state.queue.pop_front() {
                        Some(queued) => {
                            state.bytes = state.bytes.saturating_sub(queued.bytes);
                            // Drained below half the normal budget: the next overflow is a new
                            // episode and earns its own notice.
                            if state.queue.len() < inner.limits.normal_events() / 2 && state.bytes < inner.limits.normal_bytes() / 2 {
                                state.overflow_open = false;
                                state.terminal_overflow_open = false;
                            }
                            Some(queued.event)
                        }
                        None => None,
                    }
                };
                match next {
                    Some(event) => {
                        if consumer.send(event).await.is_err() {
                            let mut state = inner.lock();
                            state.snapshot.aborted += state.queue.len() as u64;
                            state.queue.clear();
                            state.bytes = 0;
                            break;
                        }
                    }
                    None => {
                        if inner.lock().producers == 0 {
                            break;
                        }
                        notified.await;
                    }
                }
            }
            let snapshot = {
                let state = inner.lock();
                Snapshot { queued: state.queue.len(), queued_bytes: state.bytes, ..state.snapshot }
            };
            if snapshot.dropped > 0 || snapshot.evicted > 0 || snapshot.terminal_overflow > 0 || snapshot.aborted > 0 {
                tracing::info!(
                    accepted = snapshot.accepted,
                    coalesced = snapshot.coalesced,
                    dropped = snapshot.dropped,
                    evicted = snapshot.evicted,
                    terminal_overflow = snapshot.terminal_overflow,
                    aborted = snapshot.aborted,
                    peak_queued = snapshot.peak_queued,
                    peak_bytes = snapshot.peak_bytes,
                    "ACP event ingress closed"
                );
            }
        });
    }
}

/// Admit one event into the locked state. `report` lets a normal drop queue the episode's error
/// notice; the notice itself is admitted with `report` off so it cannot recurse.
fn admit(limits: &Limits, state: &mut State, event: DriverEvent, report: bool) -> Admission {
    let bytes = event_bytes(&event);
    match class(&event) {
        Class::Normal => {
            if state.queue.len() < limits.normal_events() && state.bytes + bytes <= limits.normal_bytes() {
                push(state, event, bytes, Class::Normal);
                return Admission::Accepted;
            }
            if coalesce(limits, state, &event, bytes) {
                state.snapshot.coalesced += 1;
                return Admission::Coalesced;
            }
            state.snapshot.dropped += 1;
            if report && !state.overflow_open {
                state.overflow_open = true;
                state.snapshot.overflow_notices += 1;
                let snapshot = Snapshot { queued: state.queue.len(), queued_bytes: state.bytes, ..state.snapshot };
                tracing::warn!(
                    queued = snapshot.queued,
                    queued_bytes = snapshot.queued_bytes,
                    dropped = snapshot.dropped,
                    evicted = snapshot.evicted,
                    "ACP event backlog overflow: dropping normal events until the consumer catches up"
                );
                let notice = DriverEvent::Notice {
                    level: NoticeLevel::Error,
                    text: format!(
                        "The agent produced output faster than Koko could record it: the event backlog is full \
                         ({} events, {} bytes queued), so some output was dropped. The session itself is still \
                         running; send a message to continue.",
                        snapshot.queued, snapshot.queued_bytes
                    ),
                    data: Some(json!({ "acpIngress": snapshot.data() })),
                };
                admit(limits, state, notice, false);
            }
            Admission::DroppedOverflow
        }
        Class::Terminal => {
            // Evict normal events, stalest metadata first, until the terminal event fits the
            // whole budget. Terminal events already queued are never evicted.
            while state.queue.len() >= limits.total_events || state.bytes + bytes > limits.total_bytes {
                let Some(index) = eviction_candidate(state) else { break };
                let evicted = state.queue.remove(index).expect("candidate index");
                state.bytes = state.bytes.saturating_sub(evicted.bytes);
                state.snapshot.evicted += 1;
            }
            if state.queue.len() < limits.total_events && (state.bytes + bytes <= limits.total_bytes || state.queue.is_empty()) {
                if state.bytes + bytes > limits.total_bytes {
                    // A lone terminal event larger than the byte budget: admitted anyway, counted.
                    state.snapshot.terminal_overflow += 1;
                }
                push(state, event, bytes, Class::Terminal);
                Admission::Accepted
            } else {
                state.snapshot.terminal_overflow += 1;
                if !state.terminal_overflow_open {
                    state.terminal_overflow_open = true;
                    tracing::error!(
                        queued = state.queue.len(),
                        queued_bytes = state.bytes,
                        terminal_overflow = state.snapshot.terminal_overflow,
                        "ACP event backlog is full of terminal events; one could not be queued"
                    );
                }
                Admission::TerminalOverflow
            }
        }
    }
}

fn push(state: &mut State, event: DriverEvent, bytes: usize, class: Class) {
    state.queue.push_back(Queued { event, bytes, class });
    state.bytes += bytes;
    state.snapshot.accepted += 1;
    state.snapshot.peak_queued = state.snapshot.peak_queued.max(state.queue.len());
    state.snapshot.peak_bytes = state.snapshot.peak_bytes.max(state.bytes);
}

/// The normal event to evict for a terminal one: lowest shed rank, oldest first.
fn eviction_candidate(state: &State) -> Option<usize> {
    state
        .queue
        .iter()
        .enumerate()
        .filter(|(_, queued)| queued.class == Class::Normal)
        .min_by_key(|(index, queued)| (shed_rank(&queued.event), *index))
        .map(|(index, _)| index)
}

/// Fold a normal event into a queued one under pressure, so nothing is lost: a metadata update
/// replaces the queued update of its kind (only the newest matters), and a stream delta merges
/// into the queued tail delta of the same message or tool call. Byte growth still respects the
/// normal byte budget. Returns whether the event was folded in.
fn coalesce(limits: &Limits, state: &mut State, event: &DriverEvent, bytes: usize) -> bool {
    // Metadata: replace the queued update of the same kind, wherever it sits.
    let metadata = matches!(event, DriverEvent::UsageUpdated(_) | DriverEvent::CommandsUpdated(_) | DriverEvent::SessionMetadata { .. });
    if metadata {
        let same_kind = |queued: &DriverEvent| {
            matches!(
                (queued, event),
                (DriverEvent::UsageUpdated(_), DriverEvent::UsageUpdated(_))
                    | (DriverEvent::CommandsUpdated(_), DriverEvent::CommandsUpdated(_))
                    | (DriverEvent::SessionMetadata { .. }, DriverEvent::SessionMetadata { .. })
            )
        };
        if let Some(index) = state.queue.iter().position(|queued| queued.class == Class::Normal && same_kind(&queued.event)) {
            let old_bytes = state.queue[index].bytes;
            let resulting = state.bytes - old_bytes + bytes;
            if resulting <= limits.normal_bytes() || bytes <= old_bytes {
                state.queue[index].event = event.clone();
                state.queue[index].bytes = bytes;
                state.bytes = resulting;
                state.snapshot.peak_bytes = state.snapshot.peak_bytes.max(state.bytes);
                return true;
            }
        }
        return false;
    }
    // Delta tail merge: only the tail, so ordering against other events is preserved.
    let Some(tail) = state.queue.back_mut() else { return false };
    if tail.class != Class::Normal {
        return false;
    }
    let growth = match (&mut tail.event, event) {
        (
            DriverEvent::TextDelta { message_id: queued_id, origin: queued_origin, delta: queued },
            DriverEvent::TextDelta { message_id, origin, delta },
        ) if queued_id == message_id && queued_origin == origin => {
            if state.bytes + delta.len() > limits.normal_bytes() {
                return false;
            }
            queued.push_str(delta);
            delta.len()
        }
        (
            DriverEvent::ThinkingDelta { message_id: queued_id, origin: queued_origin, delta: queued },
            DriverEvent::ThinkingDelta { message_id, origin, delta },
        ) if queued_id == message_id && queued_origin == origin => {
            if state.bytes + delta.len() > limits.normal_bytes() {
                return false;
            }
            queued.push_str(delta);
            delta.len()
        }
        (DriverEvent::ToolOutputDelta { tool_call_id: queued_id, delta: queued }, DriverEvent::ToolOutputDelta { tool_call_id, delta })
            if queued_id == tool_call_id =>
        {
            if state.bytes + delta.len() > limits.normal_bytes() {
                return false;
            }
            queued.push_str(delta);
            delta.len()
        }
        _ => return false,
    };
    tail.bytes += growth;
    state.bytes += growth;
    state.snapshot.peak_bytes = state.snapshot.peak_bytes.max(state.bytes);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{EventOrigin, StopReason, Usage};

    fn limits() -> Limits {
        // Normal budget: 4 events / 3000 bytes. Whole budget: 6 events / 4000 bytes.
        Limits { total_events: 6, reserved_events: 2, total_bytes: 4000, reserved_bytes: 1000 }
    }

    fn delta(text: &str) -> DriverEvent {
        DriverEvent::TextDelta { message_id: "m1".into(), origin: EventOrigin::Root, delta: text.into() }
    }

    fn usage(used: u64) -> DriverEvent {
        DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
            context: Some(koko_protocol::ContextUsage { used_tokens: used, window_tokens: 100 }),
            limits: None,
            prompt_cache: None,
        })
    }

    fn turn_completed() -> DriverEvent {
        DriverEvent::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 0,
            anchors: Default::default(),
            partial: false,
        }
    }

    fn queued_events(ingress: &Ingress) -> Vec<DriverEvent> {
        ingress.inner.lock().queue.iter().map(|queued| queued.event.clone()).collect()
    }

    #[test]
    fn terminal_classification_covers_lifecycle_and_tool_completions() {
        assert_eq!(class(&turn_completed()), Class::Terminal);
        assert_eq!(class(&DriverEvent::Exited { code: None, error: None }), Class::Terminal);
        assert_eq!(class(&DriverEvent::PermissionWithdrawn { request_id: "r".into(), cause: None }), Class::Terminal);
        assert_eq!(class(&DriverEvent::ToolCompleted { tool_call_id: "t".into(), output: json!({}), is_error: false }), Class::Terminal);
        assert_eq!(class(&delta("hi")), Class::Normal);
    }

    #[test]
    fn normal_admission_stops_at_the_count_budget_and_reports_once_per_episode() {
        let ingress = Ingress::new(limits());
        for _ in 0..4 {
            assert_eq!(ingress.emit(delta("x")), Admission::Accepted);
        }
        // The fifth delta merges into the tail instead of dropping.
        assert_eq!(ingress.emit(delta("y")), Admission::Coalesced);
        // A different message cannot merge: dropped, with one error notice in the reserve.
        let other = DriverEvent::TextDelta { message_id: "m2".into(), origin: EventOrigin::Root, delta: "z".into() };
        assert_eq!(ingress.emit(other.clone()), Admission::DroppedOverflow);
        assert_eq!(ingress.emit(other), Admission::DroppedOverflow);
        let snapshot = ingress.snapshot();
        assert_eq!((snapshot.dropped, snapshot.overflow_notices, snapshot.coalesced), (2, 1, 1));
        let events = queued_events(&ingress);
        let notices: Vec<&DriverEvent> =
            events.iter().filter(|event| matches!(event, DriverEvent::Notice { level: NoticeLevel::Error, .. })).collect();
        assert_eq!(notices.len(), 1, "{events:?}");
        let DriverEvent::Notice { text, data, .. } = notices[0] else { unreachable!() };
        assert!(text.contains("backlog is full"), "{text}");
        assert_eq!(data.as_ref().unwrap()["acpIngress"]["dropped"], json!(1));
    }

    #[test]
    fn normal_admission_stops_at_the_byte_budget() {
        // Normal byte budget 600: tighter than the count budget for these deltas.
        let ingress = Ingress::new(Limits { total_bytes: 1600, reserved_bytes: 1000, ..limits() });
        // Each delta estimates at 128 + 2 + 200 bytes; one fits the 600-byte normal budget, two do not.
        assert_eq!(ingress.emit(delta(&"a".repeat(200))), Admission::Accepted);
        assert_eq!(ingress.emit(delta(&"b".repeat(200))), Admission::Coalesced, "tail merge while bytes allow");
        assert_eq!(ingress.emit(delta(&"c".repeat(200))), Admission::DroppedOverflow, "merge would pass the byte budget");
        let snapshot = ingress.snapshot();
        assert_eq!((snapshot.dropped, snapshot.overflow_notices, snapshot.evicted), (1, 1, 0), "{snapshot:?}");
    }

    #[test]
    fn terminal_events_use_the_reserve_and_evict_normal_events() {
        let ingress = Ingress::new(limits());
        // Fill the normal budget with metadata and deltas, then keep going with terminal events:
        // the reserve takes two, further terminal events evict normal ones, metadata first.
        assert_eq!(ingress.emit(usage(1)), Admission::Accepted);
        for _ in 0..3 {
            assert_eq!(ingress.emit(delta("x")), Admission::Accepted);
        }
        assert_eq!(ingress.emit(turn_completed()), Admission::Accepted);
        assert_eq!(ingress.emit(DriverEvent::PermissionWithdrawn { request_id: "r".into(), cause: None }), Admission::Accepted);
        assert_eq!(ingress.snapshot().evicted, 0, "the reserve held both");
        assert_eq!(ingress.emit(DriverEvent::Exited { code: None, error: None }), Admission::Accepted);
        let snapshot = ingress.snapshot();
        assert_eq!(snapshot.evicted, 1);
        let events = queued_events(&ingress);
        assert!(!events.iter().any(|event| matches!(event, DriverEvent::UsageUpdated(_))), "metadata evicted first: {events:?}");
        assert!(matches!(events.last(), Some(DriverEvent::Exited { .. })));
    }

    #[test]
    fn terminal_overflow_is_its_own_outcome_when_the_queue_is_all_terminal() {
        let ingress = Ingress::new(limits());
        for _ in 0..6 {
            assert_eq!(ingress.emit(turn_completed()), Admission::Accepted);
        }
        assert_eq!(ingress.emit(turn_completed()), Admission::TerminalOverflow);
        let snapshot = ingress.snapshot();
        assert_eq!((snapshot.queued, snapshot.terminal_overflow, snapshot.dropped), (6, 1, 0));
    }

    #[test]
    fn a_lone_terminal_event_larger_than_the_byte_budget_is_still_admitted() {
        let ingress = Ingress::new(limits());
        assert_eq!(ingress.emit(delta("x")), Admission::Accepted);
        let huge = DriverEvent::ToolCompleted { tool_call_id: "t".into(), output: json!("o".repeat(5000)), is_error: false };
        assert_eq!(ingress.emit(huge), Admission::Accepted);
        let snapshot = ingress.snapshot();
        assert_eq!((snapshot.evicted, snapshot.terminal_overflow), (1, 1), "the delta was evicted for it: {snapshot:?}");
        assert!(matches!(queued_events(&ingress).as_slice(), [DriverEvent::ToolCompleted { .. }]));
    }

    #[test]
    fn metadata_coalesces_by_kind_under_pressure() {
        let ingress = Ingress::new(limits());
        assert_eq!(ingress.emit(usage(1)), Admission::Accepted);
        for _ in 0..3 {
            assert_eq!(ingress.emit(delta("x")), Admission::Accepted);
        }
        // At the normal count budget, a newer usage update replaces the queued one.
        assert_eq!(ingress.emit(usage(2)), Admission::Coalesced);
        let events = queued_events(&ingress);
        assert_eq!(events.len(), 4);
        assert!(matches!(&events[0], DriverEvent::UsageUpdated(usage) if usage.context.as_ref().unwrap().used_tokens == 2));
        assert_eq!(ingress.snapshot().dropped, 0);
    }

    #[tokio::test]
    async fn shutdown_drains_admitted_events_then_closes() {
        let ingress = Ingress::new(limits());
        let (tx, mut rx) = mpsc::channel(1);
        ingress.forward(tx);
        ingress.emit(delta("one"));
        ingress.emit(turn_completed());
        drop(ingress);
        let mut seen = Vec::new();
        while let Some(event) = rx.recv().await {
            seen.push(event);
        }
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(matches!(seen[1], DriverEvent::TurnCompleted { .. }));
    }

    #[tokio::test]
    async fn a_gone_consumer_releases_the_queue() {
        let ingress = Ingress::new(limits());
        let (tx, rx) = mpsc::channel(1);
        ingress.forward(tx);
        drop(rx);
        ingress.emit(delta("one"));
        ingress.emit(delta("two"));
        // The forwarder's send fails and it releases what is queued instead of holding it.
        for _ in 0..100 {
            if ingress.snapshot().queued == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        let snapshot = ingress.snapshot();
        assert_eq!(snapshot.queued, 0, "{snapshot:?}");
        assert!(snapshot.aborted >= 1, "{snapshot:?}");
    }

    #[tokio::test]
    async fn a_stalled_consumer_never_blocks_admission_and_terminal_events_still_land() {
        let ingress = Ingress::new(limits());
        let (tx, mut rx) = mpsc::channel(1);
        ingress.forward(tx);
        // Nobody receives: admission stays synchronous and bounded, drops are counted, and the
        // terminal event is admitted through the reserve.
        for index in 0..50 {
            let event = DriverEvent::TextDelta { message_id: format!("m{index}"), origin: EventOrigin::Root, delta: "x".repeat(50) };
            ingress.emit(event);
        }
        assert_eq!(ingress.emit(turn_completed()), Admission::Accepted);
        let snapshot = ingress.snapshot();
        assert!(snapshot.queued <= 6, "{snapshot:?}");
        assert!(snapshot.dropped > 0, "{snapshot:?}");
        // When the consumer resumes, the failure notice and the terminal event are there.
        drop(ingress);
        let mut seen = Vec::new();
        while let Some(event) = rx.recv().await {
            seen.push(event);
        }
        assert!(seen.iter().any(|event| matches!(event, DriverEvent::Notice { level: NoticeLevel::Error, .. })), "{seen:?}");
        assert!(seen.iter().any(|event| matches!(event, DriverEvent::TurnCompleted { .. })), "{seen:?}");
    }
}
