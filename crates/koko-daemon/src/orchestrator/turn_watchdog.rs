//! Fails a turn whose provider makes no real progress instead of hanging.
//!
//! The ACP flavors already carry this guard in the driver: a wedged but
//! alive agent that sends only housekeeping (mode, command list, usage
//! counters, heartbeats) still fails at its idle budget. The native
//! harnesses had no equivalent, so a stalled call or a wedged retry loop
//! left the thread looking busy until a manual stop. This watch lives on
//! the active turn, where every provider's events pass, and covers only
//! the harnesses without a driver guard of their own.
//!
//! Real progress is assistant output, tool activity, and a request raised
//! for the user. Housekeeping never moves the clock. A turn waiting on an
//! approval, on user input, or on a running tool never trips, and host
//! sleep does not count as agent silence: a tick that arrives far later
//! than asked resets the clock instead of failing the turn.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use koko_drivers::DriverEvent;
use koko_protocol::{AcpIdleLimit, ProviderKind};

/// How long a turn may make no real progress before it fails. The same
/// generous budget the ACP flavors use, so a slow model thinking in
/// silence is not killed.
pub(super) const DEFAULT_LIMIT: Duration = Duration::from_secs(15 * 60);
/// Pins the budget in seconds, for slow local models and field diagnosis.
/// The same knob the ACP guard reads; `0` turns the watchdog off, and an
/// unreadable or absurd value (over about a year) keeps the default.
pub(super) const LIMIT_ENV: &str = "KOKO_TURN_IDLE_TIMEOUT_SECS";
/// The longest pin [`LIMIT_ENV`] may set: about a year.
const MAX_LIMIT_SECS: u64 = 365 * 24 * 60 * 60;
/// How often the watchdog looks at the active turn. Far below the budget,
/// so the trip lands close to it without waking the daemon for nothing.
pub(super) const TICK: Duration = Duration::from_secs(5);
/// A tick this much later than asked means the host slept: that is not
/// the agent's silence.
const HOST_SLEEP_TOLERANCE: Duration = Duration::from_secs(10);

/// Whether this harness still needs the daemon watch. Cursor, Antigravity,
/// Grok Build, and ACP agents run on the ACP core, which fails a silent
/// turn in the driver; watching them again here would double-guard them.
/// Both guards honor the same saved idle-limit setting and pin.
pub(super) fn needs_watch(kind: ProviderKind) -> bool {
    matches!(
        kind,
        ProviderKind::ClaudeCode | ProviderKind::Codex | ProviderKind::Opencode | ProviderKind::Pi | ProviderKind::Omp | ProviderKind::Muse
    )
}

/// The budget for one turn of `kind`: a readable environment pin wins,
/// then the saved setting, then the default. An unreadable or absurd pin
/// (over about a year) pins nothing, so it cannot disable the watch by
/// accident. The setting is read when the turn starts, so a change
/// applies to new turns only.
pub(super) fn limit_for(kind: ProviderKind, raw: Option<&str>, setting: AcpIdleLimit) -> Option<Duration> {
    if !needs_watch(kind) {
        return None;
    }
    match raw.map(str::trim).filter(|raw| !raw.is_empty()).map(str::parse::<u64>) {
        Some(Ok(0)) => None,
        Some(Ok(secs)) if secs <= MAX_LIMIT_SECS => Some(Duration::from_secs(secs)),
        _ => setting.resolve(Some(DEFAULT_LIMIT)),
    }
}

/// The budget for a turn starting now, reading the pin from the daemon's
/// environment and the saved choice from settings.
pub(super) fn limit_now(kind: ProviderKind, setting: AcpIdleLimit) -> Option<Duration> {
    limit_for(kind, std::env::var(LIMIT_ENV).ok().as_deref(), setting)
}

/// A silence budget as a person reads it ("15 minutes", "90 seconds").
pub(super) fn idle_words(limit: Duration) -> String {
    let secs = limit.as_secs();
    if secs >= 120 && secs.is_multiple_of(60) {
        format!("{} minutes", secs / 60)
    } else if secs == 60 {
        "1 minute".into()
    } else if secs == 1 {
        "1 second".into()
    } else {
        format!("{secs} seconds")
    }
}

/// One turn's progress clock. `limit: None` never trips: a harness with
/// its own guard, an internal turn, or the watchdog turned off.
#[derive(Debug)]
pub(super) struct ProgressWatch {
    limit: Option<Duration>,
    last_progress: Instant,
    /// Tool calls started and not yet completed: a running tool is work,
    /// however quiet, and never trips the watch.
    open_tools: HashSet<String>,
    /// Async questions raised and not yet answered: the turn may be
    /// waiting on the user, which is not silence.
    open_questions: HashSet<String>,
    tripped: bool,
}

impl Default for ProgressWatch {
    fn default() -> Self {
        Self::new(None)
    }
}

impl ProgressWatch {
    pub(super) fn new(limit: Option<Duration>) -> Self {
        Self { limit, last_progress: Instant::now(), open_tools: HashSet::new(), open_questions: HashSet::new(), tripped: false }
    }

    /// A settled turn reopened for a background report: the clock counts
    /// from the report, never across the idle wait before it.
    pub(super) fn reopen(&mut self) {
        self.last_progress = Instant::now();
        self.open_tools.clear();
        self.tripped = false;
    }

    /// Record one provider event. Only real progress moves the clock;
    /// housekeeping (session binding, command list, usage counters,
    /// metadata, notices a retry loop can repeat) does not.
    pub(super) fn note_event(&mut self, event: &DriverEvent) {
        match event {
            DriverEvent::TextDelta { .. }
            | DriverEvent::ThinkingDelta { .. }
            | DriverEvent::ThinkingCompleted { .. }
            | DriverEvent::MessageCompleted { .. }
            | DriverEvent::ImageReceived { .. }
            | DriverEvent::ToolOutputDelta { .. }
            | DriverEvent::RuntimeTaskStarted(_)
            | DriverEvent::RuntimeTaskResumed(_)
            | DriverEvent::RuntimeTaskUpdated(_)
            | DriverEvent::RuntimeTaskCompleted(_)
            | DriverEvent::PermissionRequest { .. }
            | DriverEvent::AppToolRequest { .. } => self.progressed(),
            DriverEvent::ToolStarted(call) => {
                self.open_tools.insert(call.id.clone());
                self.progressed();
            }
            DriverEvent::ToolCompleted { tool_call_id, .. } => {
                self.open_tools.remove(tool_call_id);
                self.progressed();
            }
            DriverEvent::AsyncQuestions(request) => {
                self.open_questions.insert(request.id.clone());
                self.progressed();
            }
            _ => {}
        }
    }

    /// The user answered an async question: the wait is over and the
    /// agent owes progress from here.
    pub(super) fn question_answered(&mut self, request_id: &str) {
        if self.open_questions.remove(request_id) {
            self.progressed();
        }
    }

    pub(super) fn progressed(&mut self) {
        self.last_progress = Instant::now();
    }

    /// Whether the turn is waiting on something that is not the agent's
    /// silence: a running tool or an unanswered question here, an
    /// approval or a daemon tool call the caller can see.
    fn busy(&self, waiting_elsewhere: bool) -> bool {
        waiting_elsewhere || !self.open_tools.is_empty() || !self.open_questions.is_empty()
    }

    /// One watchdog tick. Returns how long the turn has been silent when
    /// it trips, once. `waiting_elsewhere` is an approval card or a
    /// daemon tool call still open; `slept` is a tick that arrived far
    /// later than asked, which is the host waking, not agent silence.
    /// Waiting and sleeping both move the clock, so the budget counts
    /// only time the agent owed progress and gave none.
    pub(super) fn check(&mut self, now: Instant, waiting_elsewhere: bool, slept: bool) -> Option<Duration> {
        let limit = self.limit?;
        if self.tripped {
            return None;
        }
        if slept || self.busy(waiting_elsewhere) {
            self.last_progress = now;
            return None;
        }
        let silent = now.saturating_duration_since(self.last_progress);
        if silent >= limit {
            self.tripped = true;
            Some(silent)
        } else {
            None
        }
    }
}

/// Whether a tick that was asked for after [`TICK`] arrived late enough
/// that the host must have slept through the gap.
pub(super) fn host_slept(tick: Duration, asked: Instant, now: Instant) -> bool {
    now.saturating_duration_since(asked) > tick + HOST_SLEEP_TOLERANCE
}

impl super::Orchestrator {
    /// Watch one live session's turns until its pump ends. The pump aborts
    /// this task when the provider exits, so it never outlives the session.
    pub(super) async fn watch_turn_progress(
        self,
        thread_id: koko_protocol::ThreadId,
        live: std::sync::Arc<super::LiveSession>,
        tick: Duration,
    ) {
        let mut asked = Instant::now() + tick;
        loop {
            tokio::time::sleep_until(tokio::time::Instant::from_std(asked)).await;
            let now = Instant::now();
            let slept = host_slept(tick, asked, now);
            asked = now + tick;
            if live.is_released() || live.stop_cleanup.load(std::sync::atomic::Ordering::Relaxed) {
                return;
            }
            // Waiting on the user or on a daemon tool call is not agent
            // silence. Read each briefly and drop the guards before the
            // turn lock, so no lock is held across an await.
            let waiting = !live.pending.lock().await.is_empty()
                || live.daemon_approvals.lock().await.values().any(|approval| approval.decision.borrow().is_none())
                || !live.app_tool_requests.lock().await.is_empty();
            let trip = {
                let mut turn = live.turn.lock().await;
                turn.as_mut().filter(|turn| !turn.completed && turn.internal.is_none()).and_then(|turn| {
                    turn.progress_watch.check(now, waiting, slept).map(|silent| (turn.id, turn.response_id, turn.provider, silent))
                })
            };
            if let Some((turn_id, response_id, provider, silent)) = trip {
                self.fail_silent_turn(thread_id, &live, turn_id, response_id, provider, silent).await;
            }
        }
    }

    /// A turn made no progress for `silent`: name it in the transcript,
    /// interrupt the provider, and fail the turn through the usual
    /// cleanup so the thread is usable again at once. A session that
    /// answers the interrupt stays for the next message, as it does
    /// after a manual stop. One that never answers cannot be trusted
    /// with the next message, so it is closed and the next message
    /// restarts the agent, the same split the ACP guard makes.
    async fn fail_silent_turn(
        &self,
        thread_id: koko_protocol::ThreadId,
        live: &std::sync::Arc<super::LiveSession>,
        turn_id: koko_protocol::TurnId,
        response_id: uuid::Uuid,
        provider: ProviderKind,
        silent: Duration,
    ) {
        let name = koko_drivers::failure::label(provider);
        let words = idle_words(silent);
        tracing::warn!(%thread_id, provider = %provider, idle_secs = silent.as_secs(), "failing a turn that made no progress");
        let error = format!("{name} stopped responding after it made no progress for {words}. Send your message again.");
        let _ = self.emit(
            thread_id,
            Some(turn_id),
            koko_protocol::EventPayload::ProviderNotice {
                level: koko_protocol::NoticeLevel::Warning,
                text: format!(
                    "{name} stopped responding. No progress for {words}, so Koko stopped this turn. Send your message again to continue."
                ),
                data: None,
                problem: None,
            },
        );
        // Unwind the provider first, bounded: a wedged agent may never
        // answer the interrupt, and the turn must still fail.
        *live.steers.interrupted.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(response_id);
        let answered = matches!(tokio::time::timeout(Duration::from_secs(5), live.session.interrupt()).await, Ok(Ok(())));
        // The interrupt may have settled the turn itself; the notice
        // above already names why. Fail it only while it is still the
        // same open response, never a later turn.
        let mut closing = None;
        if answered {
            let still_open = live.turn.lock().await.as_ref().is_some_and(|turn| turn.response_id == response_id && !turn.completed);
            if !still_open {
                return;
            }
        } else {
            // Claim this exact session before failing the turn, while it
            // is still the one running this response: a queued message
            // must never be handed the wedged process, and a turn that
            // settled meanwhile (a user stop, a crash) ends this path.
            let mut sessions = self.inner.sessions.lock().await;
            let turn = live.turn.lock().await;
            if !sessions.get(&thread_id).is_some_and(|current| std::sync::Arc::ptr_eq(current, live))
                || live.is_released()
                || !turn.as_ref().is_some_and(|turn| turn.response_id == response_id && !turn.completed)
            {
                return;
            }
            let barrier = self.begin_release(thread_id);
            live.mark_released();
            live.stop_cleanup.store(true, std::sync::atomic::Ordering::Relaxed);
            sessions.remove(&thread_id);
            self.revoke_native_session(live);
            closing = Some(barrier);
        }
        let problem = koko_protocol::rpc::Problem::new(
            koko_protocol::rpc::ProblemKind::Internal,
            format!("{name} sent no turn progress for {words} while a prompt was open"),
        )
        .with_subject(provider.as_str())
        .with_copy(format!("{name} stopped responding"), format!("No progress for {words}. Send your message again to continue."))
        .with_action(koko_protocol::rpc::ProblemAction::retry("Try again"));
        // A claimed session is retiring: its own late events are dropped,
        // and this failure is the one event that still lands.
        let retiring = closing.is_some();
        if let Err(error) = self
            .process_driver_event(thread_id, live, DriverEvent::TurnFailed { error, problem: Some(problem), accounting: None }, retiring)
            .await
        {
            tracing::warn!(%thread_id, %error, "could not fail the silent turn");
        }
        if let Some(barrier) = closing {
            if let Err(error) = self.drain_pending_steers(thread_id, live, None, false, None) {
                tracing::warn!(%thread_id, %error, "failed to drain pending steers while closing a silent session");
            }
            live.continuation.lock().await.take();
            if let Err(error) = self.restore_active_runtime_tasks(thread_id, live).await {
                tracing::warn!(%thread_id, %error, "could not restore tasks while closing a silent session");
            }
            self.interrupt_runtime_tasks(thread_id, live, "Stopped because the agent stopped responding").await;
            self.spawn_released_close(thread_id, vec![live.clone()], barrier, "silent session did not close cleanly", None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{AsyncQuestionRequest, EventOrigin, NoticeLevel, ToolCall};

    fn watched(limit: Duration) -> ProgressWatch {
        ProgressWatch::new(Some(limit))
    }

    fn tool_started(id: &str) -> DriverEvent {
        DriverEvent::ToolStarted(ToolCall { id: id.into(), name: "Bash".into(), input: serde_json::json!({}), parent_id: None })
    }

    #[test]
    fn only_harnesses_without_a_driver_guard_are_watched() {
        for kind in
            [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp, ProviderKind::Muse]
        {
            assert_eq!(limit_for(kind, None, AcpIdleLimit::ProviderDefault), Some(DEFAULT_LIMIT), "{kind:?} gets the default budget");
        }
        for kind in [ProviderKind::Cursor, ProviderKind::Antigravity, ProviderKind::GrokBuild, ProviderKind::Acp] {
            assert_eq!(limit_for(kind, None, AcpIdleLimit::FiveMinutes), None, "{kind:?} keeps its driver guard");
            assert_eq!(limit_for(kind, Some("60"), AcpIdleLimit::FiveMinutes), None, "the pin never double-guards {kind:?}");
        }
    }

    #[test]
    fn the_saved_setting_bounds_the_daemon_watch_and_the_pin_wins() {
        let kind = ProviderKind::ClaudeCode;
        assert_eq!(limit_for(kind, None, AcpIdleLimit::FiveMinutes), Some(Duration::from_secs(5 * 60)));
        assert_eq!(limit_for(kind, None, AcpIdleLimit::TwoHours), Some(Duration::from_secs(120 * 60)));
        assert_eq!(limit_for(kind, None, AcpIdleLimit::Off), None, "off is honored outside ACP too");
        assert_eq!(limit_for(kind, Some("3600"), AcpIdleLimit::Off), Some(Duration::from_secs(3600)), "the pin wins over off");
        assert_eq!(limit_for(kind, Some("0"), AcpIdleLimit::FiveMinutes), None, "a pinned off wins over the setting");
    }

    #[test]
    fn the_budget_can_be_raised_or_turned_off_but_not_broken_by_a_bad_value() {
        let setting = AcpIdleLimit::ProviderDefault;
        assert_eq!(limit_for(ProviderKind::ClaudeCode, Some("3600"), setting), Some(Duration::from_secs(3600)));
        assert_eq!(limit_for(ProviderKind::ClaudeCode, Some("0"), setting), None);
        assert_eq!(limit_for(ProviderKind::ClaudeCode, Some("soon"), setting), Some(DEFAULT_LIMIT));
        assert_eq!(limit_for(ProviderKind::ClaudeCode, Some("  "), setting), Some(DEFAULT_LIMIT));
        let absurd = (MAX_LIMIT_SECS + 1).to_string();
        assert_eq!(
            limit_for(ProviderKind::ClaudeCode, Some(&absurd), AcpIdleLimit::TenMinutes),
            Some(Duration::from_secs(10 * 60)),
            "over about a year pins nothing, so the saved setting decides"
        );
    }

    #[test]
    fn a_silent_turn_trips_at_the_budget_and_only_once() {
        let mut watch = watched(Duration::from_secs(60));
        let start = watch.last_progress;
        assert_eq!(watch.check(start + Duration::from_secs(59), false, false), None);
        assert_eq!(watch.check(start + Duration::from_secs(60), false, false), Some(Duration::from_secs(60)));
        assert_eq!(watch.check(start + Duration::from_secs(600), false, false), None, "one trip per turn");
    }

    #[test]
    fn housekeeping_does_not_postpone_the_trip() {
        let mut watch = watched(Duration::from_secs(60));
        let start = watch.last_progress;
        for event in [
            DriverEvent::SessionBound { session_id: "s".into(), model: None },
            DriverEvent::CommandsUpdated(Vec::new()),
            DriverEvent::SessionMetadata { title: Some("t".into()), effort: None },
            DriverEvent::Notice { level: NoticeLevel::Warning, text: "Retrying".into(), data: None },
            DriverEvent::ResponseStarted,
        ] {
            watch.note_event(&event);
        }
        assert_eq!(watch.last_progress, start, "housekeeping never moves the clock");
        assert!(watch.check(start + Duration::from_secs(60), false, false).is_some());
    }

    #[test]
    fn real_output_resets_the_clock() {
        let mut watch = watched(Duration::from_secs(60));
        watch.note_event(&DriverEvent::TextDelta { message_id: "m".into(), origin: EventOrigin::Root, delta: "hi".into() });
        let start = watch.last_progress;
        assert_eq!(watch.check(start + Duration::from_secs(59), false, false), None);
    }

    #[test]
    fn a_running_tool_never_trips_and_its_end_restarts_the_clock() {
        let mut watch = watched(Duration::from_secs(60));
        watch.note_event(&tool_started("t1"));
        let start = watch.last_progress;
        // Quiet far past the budget while the tool runs: no trip, and the
        // waiting time is given back when the tool ends.
        assert_eq!(watch.check(start + Duration::from_secs(3600), false, false), None);
        watch.note_event(&DriverEvent::ToolCompleted { tool_call_id: "t1".into(), output: "done".into(), is_error: false });
        let end = watch.last_progress;
        assert_eq!(watch.check(end + Duration::from_secs(59), false, false), None);
        assert!(watch.check(end + Duration::from_secs(60), false, false).is_some(), "silence after the tool still trips");
    }

    #[test]
    fn waiting_on_the_user_never_trips() {
        // An approval card or daemon tool call the caller can see.
        let mut watch = watched(Duration::from_secs(60));
        let start = watch.last_progress;
        assert_eq!(watch.check(start + Duration::from_secs(3600), true, false), None);
        // An unanswered async question tracked here, until it is answered.
        let mut watch = watched(Duration::from_secs(60));
        watch.note_event(&DriverEvent::AsyncQuestions(AsyncQuestionRequest { id: "q1".into(), questions: Vec::new() }));
        let start = watch.last_progress;
        assert_eq!(watch.check(start + Duration::from_secs(3600), false, false), None);
        watch.question_answered("q1");
        let answered = watch.last_progress;
        assert!(watch.check(answered + Duration::from_secs(60), false, false).is_some());
    }

    #[test]
    fn host_sleep_is_not_counted_as_silence() {
        let mut watch = watched(Duration::from_secs(60));
        let start = watch.last_progress;
        let woke = start + Duration::from_secs(3600);
        assert_eq!(watch.check(woke, false, true), None, "the slept hour is given back");
        assert_eq!(watch.check(woke + Duration::from_secs(59), false, false), None);
        assert!(watch.check(woke + Duration::from_secs(60), false, false).is_some());
        assert!(host_slept(TICK, start, start + TICK + HOST_SLEEP_TOLERANCE + Duration::from_secs(1)));
        assert!(!host_slept(TICK, start, start + TICK + Duration::from_secs(1)), "a slightly late tick is not sleep");
    }

    #[test]
    fn an_unwatched_turn_never_trips() {
        let mut watch = ProgressWatch::default();
        assert_eq!(watch.check(Instant::now() + Duration::from_secs(86_400), false, false), None);
    }

    #[test]
    fn idle_words_read_plainly() {
        assert_eq!(idle_words(Duration::from_secs(15 * 60)), "15 minutes");
        assert_eq!(idle_words(Duration::from_secs(90)), "90 seconds");
        assert_eq!(idle_words(Duration::from_secs(60)), "1 minute");
        assert_eq!(idle_words(Duration::from_secs(1)), "1 second");
    }
}
