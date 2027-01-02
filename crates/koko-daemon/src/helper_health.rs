//! Health of the one-shot helper models behind thread titles, recaps, commit
//! messages and pull request text (#297).
//!
//! Tracked from real requests only: reading the snapshot never probes a
//! provider, and nothing here is persisted, so a daemon restart starts clean.
//! Configuration failures surface on the first real request; runtime failures
//! only after three consecutive failures, and any success clears them. A
//! deterministic refusal (sign-in, permission, balance) pauses the candidate
//! at once; five failures in the last ten requests pause it for 60 seconds
//! (three in the window is the warning the snapshot reports). A paused
//! candidate is skipped until the pause ends, and the next real request is
//! its only retry. Cancelled requests never count, and switching the account
//! a thread generates under resets everything.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use koko_protocol::methods::{HelperCandidateHealth, HelperFailureKind, HelperHealthResult, HelperTextFeature};
use koko_protocol::{ProblemKind, ProviderKind};

/// Consecutive runtime failures before the failure surfaces.
const SURFACE_AFTER: u32 = 3;
/// The rolling window per candidate, and the failures in it that pause it.
const WINDOW: usize = 10;
const PAUSE_AFTER_IN_WINDOW: u32 = 5;
/// Failures in the window that already count as a warning worth showing.
const WARN_AFTER_IN_WINDOW: u32 = 3;
const PAUSE: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Candidate {
    consecutive: u32,
    /// The last [`WINDOW`] real requests: `true` for a failure.
    window: VecDeque<bool>,
    paused_until: Option<Instant>,
    surfaced: bool,
    failure: Option<HelperFailureKind>,
    reason: String,
    features: BTreeSet<HelperTextFeature>,
    substitute: Option<ProviderKind>,
}

impl Candidate {
    fn failures_in_window(&self) -> u32 {
        self.window.iter().filter(|failed| **failed).count() as u32
    }
}

#[derive(Default)]
struct State {
    /// The account helpers last generated under (`kind:instance` of the thread).
    account: Option<String>,
    candidates: HashMap<ProviderKind, Candidate>,
}

pub struct HelperHealth {
    state: Mutex<State>,
    changed: tokio::sync::broadcast::Sender<HelperHealthResult>,
}

impl Default for HelperHealth {
    fn default() -> Self {
        Self::new()
    }
}

impl HelperHealth {
    pub fn new() -> Self {
        Self { state: Mutex::new(State::default()), changed: tokio::sync::broadcast::channel(64).0 }
    }

    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<HelperHealthResult> {
        self.changed.subscribe()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn publish(&self, state: &State) {
        let _ = self.changed.send(snapshot(state, Instant::now()));
    }

    /// Note the account this request generates under. A switch resets all
    /// health: the old account's failures say nothing about the new one.
    pub fn note_account(&self, account: &str) {
        let mut state = self.lock();
        if state.account.as_deref() == Some(account) {
            return;
        }
        let had_surfaced = state.candidates.values().any(|c| c.surfaced);
        state.account = Some(account.to_string());
        state.candidates.clear();
        if had_surfaced {
            self.publish(&state);
        }
    }

    /// Why `kind` is skipped right now, or `None` when a real request may try
    /// it. An expired pause clears here: this request is the retry.
    pub fn paused_reason(&self, kind: ProviderKind) -> Option<String> {
        self.paused_reason_at(kind, Instant::now())
    }

    fn paused_reason_at(&self, kind: ProviderKind, now: Instant) -> Option<String> {
        let mut state = self.lock();
        let candidate = state.candidates.get_mut(&kind)?;
        match candidate.paused_until {
            Some(until) if until > now => Some(format!("paused after repeated failures ({})", candidate.reason)),
            Some(_) => {
                candidate.paused_until = None;
                None
            }
            None => None,
        }
    }

    /// A real request succeeded. Clears the candidate's own failures, and
    /// names it as the substitute on every candidate that failed before it in
    /// the same chain, so the notice can say what generated instead.
    pub fn record_success(&self, kind: ProviderKind, failed_before: &[ProviderKind]) {
        let mut state = self.lock();
        let mut changed = false;
        if let Some(candidate) = state.candidates.get_mut(&kind) {
            changed = candidate.surfaced || candidate.consecutive > 0;
            candidate.consecutive = 0;
            candidate.paused_until = None;
            candidate.surfaced = false;
            candidate.failure = None;
            candidate.reason.clear();
            candidate.features.clear();
            candidate.substitute = None;
            candidate.window.push_back(false);
            while candidate.window.len() > WINDOW {
                candidate.window.pop_front();
            }
        }
        for failed in failed_before {
            if *failed == kind {
                continue;
            }
            if let Some(candidate) = state.candidates.get_mut(failed)
                && candidate.surfaced
                && candidate.substitute != Some(kind)
            {
                candidate.substitute = Some(kind);
                changed = true;
            }
        }
        if changed {
            self.publish(&state);
        }
    }

    /// A real request failed. Configuration and deterministic failures surface
    /// at once (deterministic also pauses); runtime failures surface after
    /// [`SURFACE_AFTER`] consecutive, or as a warning at
    /// [`WARN_AFTER_IN_WINDOW`] failures in the window, and pause at
    /// [`PAUSE_AFTER_IN_WINDOW`].
    pub fn record_failure(&self, kind: ProviderKind, failure: HelperFailureKind, reason: String, feature: HelperTextFeature) {
        self.record_failure_at(kind, failure, reason, feature, Instant::now());
    }

    fn record_failure_at(&self, kind: ProviderKind, failure: HelperFailureKind, reason: String, feature: HelperTextFeature, now: Instant) {
        let mut state = self.lock();
        let candidate = state.candidates.entry(kind).or_default();
        candidate.consecutive += 1;
        candidate.window.push_back(true);
        while candidate.window.len() > WINDOW {
            candidate.window.pop_front();
        }
        candidate.failure = Some(failure);
        candidate.reason = reason;
        candidate.features.insert(feature);
        candidate.substitute = None;
        match failure {
            HelperFailureKind::Configuration => candidate.surfaced = true,
            HelperFailureKind::Deterministic => {
                candidate.surfaced = true;
                candidate.paused_until = Some(now + PAUSE);
            }
            HelperFailureKind::Runtime => {
                if candidate.consecutive >= SURFACE_AFTER || candidate.failures_in_window() >= WARN_AFTER_IN_WINDOW {
                    candidate.surfaced = true;
                }
                if candidate.failures_in_window() >= PAUSE_AFTER_IN_WINDOW {
                    candidate.paused_until = Some(now + PAUSE);
                }
            }
        }
        if candidate.surfaced {
            self.publish(&state);
        }
    }

    /// A request the person or a deadline cancelled: never counted, by design.
    /// Callers with a cancellation signal report it here so the rule stays explicit.
    #[allow(dead_code)]
    pub fn record_cancelled(&self, _kind: ProviderKind) {}

    pub fn snapshot(&self) -> HelperHealthResult {
        snapshot(&self.lock(), Instant::now())
    }
}

fn snapshot(state: &State, now: Instant) -> HelperHealthResult {
    let mut candidates: Vec<HelperCandidateHealth> = state
        .candidates
        .iter()
        .filter(|(_, candidate)| candidate.surfaced)
        .map(|(kind, candidate)| HelperCandidateHealth {
            kind: *kind,
            failure: candidate.failure.unwrap_or(HelperFailureKind::Runtime),
            reason: candidate.reason.clone(),
            consecutive_failures: candidate.consecutive,
            failures_in_window: candidate.failures_in_window(),
            paused_for_ms: candidate.paused_until.filter(|until| *until > now).map(|until| (until - now).as_millis() as u64),
            features: candidate.features.iter().copied().collect(),
            substitute: candidate.substitute,
        })
        .collect();
    candidates.sort_by_key(|candidate| candidate.kind.as_str());
    HelperHealthResult { candidates }
}

/// Classify a driver failure. A refusal retrying cannot fix (sign-in,
/// permission, balance) is deterministic; a missing or too-old binary is
/// configuration; everything else is runtime.
pub fn classify(error: &koko_drivers::DriverError) -> HelperFailureKind {
    use koko_drivers::DriverError;
    match error {
        DriverError::BinaryNotFound(_) | DriverError::VersionTooOld { .. } | DriverError::Unsupported(_) => {
            HelperFailureKind::Configuration
        }
        DriverError::Problem { problem, .. } if matches!(problem.kind, ProblemKind::SignedOut | ProblemKind::Permission) => {
            HelperFailureKind::Deterministic
        }
        _ if deterministic_text(&error.to_string()) => HelperFailureKind::Deterministic,
        _ => HelperFailureKind::Runtime,
    }
}

fn deterministic_text(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    // A status code is three digits: a longer number that starts with one,
    // such as a 4030 ms timeout, is not a refusal.
    let status = |code: &str| text.match_indices(code).any(|(i, _)| !text[i + code.len()..].starts_with(|c: char| c.is_ascii_digit()));
    if status(" 401") || status(" 403") {
        return true;
    }
    [
        "unauthorized",
        "not signed in",
        "not logged in",
        "please log in",
        "please sign in",
        "authentication",
        "permission denied",
        "forbidden",
        "insufficient balance",
        "insufficient credit",
        "insufficient quota",
        "billing",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fail(health: &HelperHealth, kind: ProviderKind, failure: HelperFailureKind) {
        health.record_failure(kind, failure, "boom".into(), HelperTextFeature::ThreadTitles);
    }

    #[test]
    fn one_transient_failure_stays_silent_three_consecutive_show_one_success_clears() {
        let health = HelperHealth::new();
        health.note_account("codex:default");
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        assert!(health.snapshot().candidates.is_empty(), "one transient failure stays silent");
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        let shown = health.snapshot().candidates;
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].consecutive_failures, 3);
        assert_eq!(shown[0].features, vec![HelperTextFeature::ThreadTitles]);
        health.record_success(ProviderKind::Codex, &[]);
        assert!(health.snapshot().candidates.is_empty(), "one success clears");
    }

    #[test]
    fn a_configuration_failure_surfaces_on_the_first_real_request() {
        let health = HelperHealth::new();
        fail(&health, ProviderKind::Codex, HelperFailureKind::Configuration);
        let shown = health.snapshot().candidates;
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].failure, HelperFailureKind::Configuration);
        assert_eq!(shown[0].paused_for_ms, None, "configuration does not pause: fixing the setting is the retry");
    }

    #[test]
    fn a_deterministic_refusal_pauses_at_once_until_the_pause_ends() {
        let health = HelperHealth::new();
        let now = Instant::now();
        health.record_failure_at(
            ProviderKind::ClaudeCode,
            HelperFailureKind::Deterministic,
            "not signed in".into(),
            HelperTextFeature::CommitMessages,
            now,
        );
        assert!(health.paused_reason_at(ProviderKind::ClaudeCode, now).is_some(), "paused at once");
        assert!(health.paused_reason_at(ProviderKind::ClaudeCode, now + PAUSE - Duration::from_secs(1)).is_some());
        assert!(health.paused_reason_at(ProviderKind::ClaudeCode, now + PAUSE).is_none(), "after 60s a real request may retry");
        assert_eq!(health.snapshot().candidates.len(), 1, "still surfaced until a success clears it");
    }

    #[test]
    fn five_failures_in_the_last_ten_pause_and_three_warn() {
        let health = HelperHealth::new();
        // Interleave successes so the consecutive rule never fires: only the window can.
        for _ in 0..2 {
            fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
            health.record_success(ProviderKind::Codex, &[]);
        }
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        let shown = health.snapshot().candidates;
        assert_eq!(shown.len(), 1, "three in the window warns");
        assert_eq!(shown[0].failures_in_window, 3);
        assert_eq!(shown[0].paused_for_ms, None);
        health.record_success(ProviderKind::Codex, &[]);
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        health.record_success(ProviderKind::Codex, &[]);
        fail(&health, ProviderKind::Codex, HelperFailureKind::Runtime);
        let shown = health.snapshot().candidates;
        assert_eq!(shown[0].failures_in_window, 5);
        assert!(shown[0].paused_for_ms.is_some(), "five in the last ten pauses for 60s");
        assert!(health.paused_reason(ProviderKind::Codex).is_some());
    }

    #[test]
    fn an_account_switch_resets_and_cancelled_requests_never_count() {
        let health = HelperHealth::new();
        health.note_account("codex:default");
        fail(&health, ProviderKind::Codex, HelperFailureKind::Configuration);
        assert_eq!(health.snapshot().candidates.len(), 1);
        health.note_account("codex:work");
        assert!(health.snapshot().candidates.is_empty(), "an account switch resets");
        health.record_cancelled(ProviderKind::Codex);
        health.record_cancelled(ProviderKind::Codex);
        health.record_cancelled(ProviderKind::Codex);
        assert!(health.snapshot().candidates.is_empty(), "cancelled requests don't count");
    }

    #[test]
    fn a_fallback_success_names_the_substitute_on_the_failed_candidate() {
        let health = HelperHealth::new();
        fail(&health, ProviderKind::Codex, HelperFailureKind::Configuration);
        health.record_success(ProviderKind::ClaudeCode, &[ProviderKind::Codex]);
        let shown = health.snapshot().candidates;
        assert_eq!(shown[0].substitute, Some(ProviderKind::ClaudeCode));
    }

    #[test]
    fn classification_separates_refusals_from_transient_failures() {
        use koko_drivers::DriverError;
        assert_eq!(classify(&DriverError::BinaryNotFound("codex".into())), HelperFailureKind::Configuration);
        assert_eq!(classify(&DriverError::Protocol("claude exited with 1: not signed in".into())), HelperFailureKind::Deterministic);
        assert_eq!(classify(&DriverError::Protocol("codex one-shot timed out".into())), HelperFailureKind::Runtime);
        assert_eq!(classify(&DriverError::Protocol("provider returned 403".into())), HelperFailureKind::Deterministic);
        // A longer number starting with a status code is not the status: a
        // timeout measured in milliseconds stays a runtime failure, so it
        // neither surfaces at once nor pauses the candidate.
        assert_eq!(classify(&DriverError::Protocol("codex one-shot timed out after 4030 ms".into())), HelperFailureKind::Runtime);
        assert_eq!(classify(&DriverError::Protocol("request took 4012 ms and timed out".into())), HelperFailureKind::Runtime);
    }
}
