//! Draining in-flight work before a daemon restart or update (issue #305).
//!
//! A drain closes admission first: new sends, queued follow-up dispatch,
//! schedule runs, and new terminals are refused retryably while work already
//! in flight finishes. Admission is epoch-guarded, so a send that was
//! admitted before the drain but only reaches the point of creating work
//! after it cannot create work late. The wait is bounded; when it expires the
//! drain defers, admission resumes, and nothing is lost or duplicated. A
//! person answering an approval or a question cancels the drain: someone is
//! here, so the restart waits. Only a settled drain keeps admission closed,
//! for the caller to restart or update into.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use koko_protocol::methods::{DaemonDrainBlocker, DaemonDrainCategory, DaemonDrainReport};
use koko_protocol::{HarnessUpdateStatus, OutboxState};

use crate::state::AppState;

/// How long a drain waits when the caller does not say. The default wait is
/// an owner pick; this keeps a restart from hanging on a stuck category
/// while giving a finishing turn room to land.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// The longest wait a caller may ask for.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(300);
/// How often the blocker report is re-read while waiting.
const POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Open,
    Draining,
    /// Settled: admission stays closed until the process goes away or a
    /// caller cancels explicitly.
    Drained,
}

#[derive(Debug)]
struct State {
    epoch: u64,
    phase: Phase,
    reason: String,
}

/// The admission gate every new piece of work passes. Cheap to clone; the
/// orchestrator and the daemon state share one.
#[derive(Debug, Clone)]
pub struct DrainGate {
    inner: Arc<Mutex<State>>,
}

impl Default for DrainGate {
    fn default() -> Self {
        Self::new()
    }
}

/// A send the drain turned away. Retryable under the same message id: no
/// turn and no queue row was created for it.
#[derive(Debug)]
pub struct DrainRefused {
    reason: String,
}

impl std::fmt::Display for DrainRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Koko is draining in-flight work before {} and is not taking new messages yet. Try again in a moment.", self.reason)
    }
}

impl std::error::Error for DrainRefused {}

impl DrainGate {
    pub fn new() -> Self {
        Self { inner: Arc::new(Mutex::new(State { epoch: 0, phase: Phase::Open, reason: String::new() })) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The epoch a new send is admitted under. Capture it when the send
    /// arrives and check it again where work is created ([`Self::admit`]).
    pub fn epoch(&self) -> u64 {
        self.lock().epoch
    }

    pub fn is_open(&self) -> bool {
        self.lock().phase == Phase::Open
    }

    /// Whether admission is closed right now, for workers that should hold
    /// their work instead of starting it (queue dispatch, the scheduler).
    pub fn is_draining(&self) -> bool {
        !self.is_open()
    }

    /// Refuse a send that arrives while admission is closed.
    pub fn refuse_if_closed(&self) -> Result<(), DrainRefused> {
        let state = self.lock();
        if state.phase == Phase::Open { Ok(()) } else { Err(DrainRefused { reason: state.reason.clone() }) }
    }

    /// The epoch check at the point work is created. A token from before the
    /// drain (or from a drain that has since deferred or been cancelled) is
    /// stale and creates nothing.
    pub fn admit(&self, epoch: u64) -> Result<(), DrainRefused> {
        let state = self.lock();
        if state.phase == Phase::Open && state.epoch == epoch {
            Ok(())
        } else {
            Err(DrainRefused { reason: if state.reason.is_empty() { "a restart".into() } else { state.reason.clone() } })
        }
    }

    /// Close admission and start a drain, returning its epoch. A drain
    /// already running or settled is joined, not restarted, so competing
    /// restart and update attempts share one epoch.
    pub(crate) fn begin(&self, reason: &str) -> u64 {
        let mut state = self.lock();
        if state.phase == Phase::Open {
            state.epoch += 1;
            state.phase = Phase::Draining;
            state.reason = if reason.is_empty() { "a restart".into() } else { reason.to_string() };
        }
        state.epoch
    }

    fn phase(&self) -> (u64, Phase) {
        let state = self.lock();
        (state.epoch, state.phase)
    }

    /// Mark the drain settled. False when it was cancelled meanwhile.
    pub(crate) fn settle(&self, epoch: u64) -> bool {
        let mut state = self.lock();
        if state.epoch == epoch && state.phase == Phase::Draining {
            state.phase = Phase::Drained;
            true
        } else {
            state.epoch == epoch && state.phase == Phase::Drained
        }
    }

    /// Resume admission after a deferral. The epoch moves again so sends
    /// admitted before or during the drain stay stale.
    pub(crate) fn defer(&self, epoch: u64) {
        let mut state = self.lock();
        if state.epoch == epoch && state.phase == Phase::Draining {
            state.epoch += 1;
            state.phase = Phase::Open;
            state.reason.clear();
        }
    }

    /// Cancel a running drain because a person interacted with the daemon.
    /// A settled drain is the caller's to cancel explicitly, not this.
    pub fn cancel_for_interaction(&self) -> bool {
        let mut state = self.lock();
        if state.phase != Phase::Draining {
            return false;
        }
        state.epoch += 1;
        state.phase = Phase::Open;
        state.reason.clear();
        true
    }

    /// Cancel any drain, settled or not, resuming admission. Returns the
    /// epoch that was cancelled, or the current epoch when none was running.
    fn cancel(&self) -> u64 {
        let mut state = self.lock();
        let epoch = state.epoch;
        if state.phase != Phase::Open {
            state.epoch += 1;
            state.phase = Phase::Open;
            state.reason.clear();
        }
        epoch
    }
}

fn blocker(category: DaemonDrainCategory, count: Option<usize>, detail: String) -> DaemonDrainBlocker {
    DaemonDrainBlocker { category, count: count.map(|count| u32::try_from(count).unwrap_or(u32::MAX)), detail, devices: Vec::new() }
}

fn counted<T>(result: anyhow::Result<Vec<T>>) -> Option<usize> {
    result.map(|items| items.len()).ok()
}

/// The blocker report right now: every category with its count, unknown
/// where a category could not be read rather than a false zero.
pub async fn blockers(state: &AppState) -> Vec<DaemonDrainBlocker> {
    let turns = counted(state.store.threads_running());
    let queue = crate::maintenance::activity(state).await.map(|activity| activity.queued_messages as usize).ok();
    let interactions = counted(state.store.approvals_pending(None));
    let scheduler = state.orchestrator.schedule_launching();
    let terminals = state.terminals.alive();
    let sign_ins = state.account_logins.waiting();
    let imports = state.session_imports.running();
    let agent_updates = state.harness_updates.list().iter().filter(|record| matches!(record.status, HarnessUpdateStatus::Updating)).count();
    let background = sign_ins + imports + agent_updates;
    // Queued deliveries to offline machines survive a restart in the outbox;
    // only a delivery in flight would be interrupted, so only it blocks.
    // The report names the machines those deliveries are headed to.
    let sending = state.store.outbox_list(None, Some(OutboxState::Sending)).ok();
    let remote = sending.as_ref().map(|items| items.len());
    let mut remote_devices: Vec<String> = Vec::new();
    for item in sending.iter().flatten() {
        let name = state
            .orchestrator
            .remote_hub()
            .and_then(|hub| hub.target(&item.target))
            .map(|target| target.name)
            .unwrap_or_else(|| item.target.clone());
        if !remote_devices.contains(&name) {
            remote_devices.push(name);
        }
    }
    remote_devices.sort();
    let remote_queued = counted(state.store.outbox_list(None, Some(OutboxState::Queued))).unwrap_or(0);
    vec![
        blocker(DaemonDrainCategory::Turns, turns, "turns running or waiting on an approval".into()),
        blocker(DaemonDrainCategory::QueueWrites, queue, "follow-ups waiting in a thread queue".into()),
        blocker(DaemonDrainCategory::Interactions, interactions, "approvals waiting for a person".into()),
        blocker(DaemonDrainCategory::Scheduler, Some(scheduler), "schedule runs being started".into()),
        blocker(DaemonDrainCategory::Terminals, Some(terminals), "live terminals".into()),
        blocker(
            DaemonDrainCategory::Background,
            Some(background),
            format!("{sign_ins} sign-ins, {imports} session imports, {agent_updates} agent updates"),
        ),
        DaemonDrainBlocker {
            devices: remote_devices,
            ..blocker(
                DaemonDrainCategory::Remote,
                remote,
                format!("deliveries in flight to other machines; {remote_queued} queued deliveries are kept across a restart"),
            )
        },
    ]
}

fn settled(blockers: &[DaemonDrainBlocker]) -> bool {
    blockers.iter().all(|blocker| blocker.count == Some(0))
}

/// One line naming what still blocks, for update status and logs.
pub fn summarize(blockers: &[DaemonDrainBlocker]) -> String {
    let parts: Vec<String> = blockers
        .iter()
        .filter(|blocker| blocker.count != Some(0))
        .map(|blocker| {
            let category =
                serde_json::to_value(blocker.category).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default();
            match blocker.count {
                Some(count) => format!("{category}: {count}"),
                None => format!("{category}: unknown"),
            }
        })
        .collect();
    if parts.is_empty() { "nothing in flight".into() } else { parts.join(", ") }
}

/// Drain in-flight work, waiting at most `timeout` (clamped). Settled keeps
/// admission closed for the restart or update; deferred and cancelled resume
/// it. `timeout` of zero only reports, deferring at once when work remains.
pub async fn drain(state: &AppState, reason: &str, timeout: Duration) -> DaemonDrainReport {
    let gate = &state.drain;
    let epoch = gate.begin(reason);
    let deadline = tokio::time::Instant::now() + timeout.min(MAX_TIMEOUT);
    loop {
        let report = blockers(state).await;
        let (current_epoch, phase) = gate.phase();
        if current_epoch != epoch || phase == Phase::Open {
            // A person interacted, or a caller cancelled: admission resumed.
            return DaemonDrainReport { epoch, settled: false, deferred: false, cancelled: true, blockers: report };
        }
        if settled(&report) {
            if gate.settle(epoch) {
                tracing::info!(epoch, reason, "drain settled; admission stays closed for the restart or update");
                return DaemonDrainReport { epoch, settled: true, deferred: false, cancelled: false, blockers: report };
            }
            continue;
        }
        if tokio::time::Instant::now() >= deadline {
            gate.defer(epoch);
            tracing::info!(epoch, reason, blockers = %summarize(&report), "drain deferred; admission resumed");
            return DaemonDrainReport { epoch, settled: false, deferred: true, cancelled: false, blockers: report };
        }
        tokio::time::sleep(POLL.min(deadline.saturating_duration_since(tokio::time::Instant::now()))).await;
    }
}

/// Cancel a drain explicitly and report what was still in flight.
pub async fn cancel(state: &AppState) -> DaemonDrainReport {
    let epoch = state.drain.cancel();
    DaemonDrainReport { epoch, settled: false, deferred: false, cancelled: true, blockers: blockers(state).await }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pre_drain_send_cannot_create_work_after_the_drain_starts() {
        let gate = DrainGate::new();
        let admitted = gate.epoch();
        assert!(gate.admit(admitted).is_ok());
        let epoch = gate.begin("an update");
        assert_ne!(epoch, admitted);
        // The send was admitted before the drain and dispatched after it.
        assert!(gate.admit(admitted).is_err(), "a stale epoch creates nothing");
        assert!(gate.refuse_if_closed().is_err(), "new sends are refused while draining");
        // Deferral resumes admission, but the stale send stays stale: its
        // retry is admitted under the new epoch and creates work once.
        gate.defer(epoch);
        assert!(gate.admit(admitted).is_err());
        assert!(gate.admit(gate.epoch()).is_ok());
    }

    #[test]
    fn an_interaction_cancels_a_running_drain_but_not_a_settled_one() {
        let gate = DrainGate::new();
        let epoch = gate.begin("a restart");
        assert!(gate.cancel_for_interaction());
        assert!(gate.is_open(), "admission resumed");
        assert!(gate.admit(epoch).is_err(), "sends from the cancelled drain stay stale");

        let epoch = gate.begin("a restart");
        assert!(gate.settle(epoch));
        assert!(!gate.cancel_for_interaction(), "a settled drain is not undone by an interaction");
        assert!(gate.is_draining(), "admission stays closed for the restart");
        assert_eq!(gate.cancel(), epoch, "an explicit cancel still resumes admission");
        assert!(gate.is_open());
    }

    #[test]
    fn competing_drains_join_one_epoch() {
        let gate = DrainGate::new();
        let first = gate.begin("an update");
        assert_eq!(gate.begin("a restart"), first, "a second attempt joins the drain in flight");
        assert!(gate.settle(first));
        assert_eq!(gate.begin("a restart"), first, "a settled drain is joined, not restarted");
    }

    #[tokio::test]
    async fn an_idle_daemon_settles_with_every_category_reported() {
        let dir = crate::network::testutil::TempDir::new("drain");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        let report = drain(&state, "an update", Duration::ZERO).await;
        assert!(report.settled && !report.deferred && !report.cancelled, "{report:?}");
        assert_eq!(report.blockers.len(), 7, "every category is named");
        assert!(report.blockers.iter().all(|blocker| blocker.count == Some(0)), "{report:?}");
        assert!(state.drain.is_draining(), "admission stays closed for the update");
        let cancelled = cancel(&state).await;
        assert!(cancelled.cancelled);
        assert!(state.drain.is_open(), "an explicit cancel resumes admission");
    }

    #[tokio::test]
    async fn the_remote_blocker_names_the_machines_deliveries_are_headed_to() {
        let dir = crate::network::testutil::TempDir::new("drain-remote");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        for target in ["laptop", "laptop", "studio"] {
            let now = chrono::Utc::now();
            state
                .store
                .outbox_insert(&koko_protocol::OutboxItem {
                    id: uuid::Uuid::now_v7(),
                    operation_id: uuid::Uuid::now_v7(),
                    target: target.into(),
                    kind: koko_protocol::OutboxKind::ThreadSend,
                    payload: serde_json::json!({}),
                    origin: None,
                    state: OutboxState::Sending,
                    attempts: 1,
                    next_attempt_at: None,
                    last_error: None,
                    result: None,
                    created_at: now,
                    expires_at: now + chrono::Duration::days(1),
                    updated_at: now,
                })
                .unwrap();
        }
        let report = blockers(&state).await;
        let remote = report.iter().find(|blocker| blocker.category == DaemonDrainCategory::Remote).unwrap();
        assert_eq!(remote.count, Some(3));
        assert_eq!(remote.devices, ["laptop", "studio"], "each machine named once");
        assert!(report.iter().filter(|blocker| blocker.category != DaemonDrainCategory::Remote).all(|blocker| blocker.devices.is_empty()));
    }

    #[test]
    fn unknown_counts_block_settling_and_are_named_in_the_summary() {
        let report = vec![
            blocker(DaemonDrainCategory::Turns, Some(2), String::new()),
            blocker(DaemonDrainCategory::Remote, None, String::new()),
            blocker(DaemonDrainCategory::Terminals, Some(0), String::new()),
        ];
        assert!(!settled(&report), "unknown is not zero");
        assert_eq!(summarize(&report), "turns: 2, remote: unknown");
        assert!(settled(&[blocker(DaemonDrainCategory::Turns, Some(0), String::new())]));
    }
}
