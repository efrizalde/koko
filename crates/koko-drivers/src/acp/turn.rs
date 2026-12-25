//! A prompt's life: how it settles (its answer, the agent's own completion notice, or a Stop the agent
//! ignores), steering by a follow-up prompt, and the wait for a resumed session's replay.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures::StreamExt;

use agent_client_protocol::schema::v1::{ContentBlock, StopReason as AcpStop};
use koko_protocol::{AcpIdleLimit, PermissionMode, StopReason, Usage};
use tokio::sync::{mpsc, oneshot};

use crate::{DriverError, DriverEvent, Result, SessionConfig};

/// How long a resumed session's replay may stay quiet before the load counts as done. Grok can leave
/// `session/load` unanswered after it has replayed the conversation (T3 Code, 52b04b947e).
pub(crate) const LOAD_REPLAY_IDLE: Duration = Duration::from_secs(2);
/// The longest Koko waits for `session/load` (or a quiet replay) before giving up.
pub(crate) const LOAD_TIMEOUT: Duration = Duration::from_secs(90);
/// How long a `session/load` may make no replay progress before it counts as wedged, for an
/// agent whose load has no total bound because a big conversation replays for a long time.
/// Progress resets it, so a long replay is never cut off; only silence fails. The same
/// generous bound as a silent turn.
pub(crate) const LOAD_STALL: Duration = DEFAULT_INACTIVITY;

/// How long the agent has to answer a Stop or Close before the turn ends as interrupted without it.
pub(crate) const CANCEL_GRACE: Duration = Duration::from_secs(5);

/// How long a completion notice waits for the prompt's own answer before it ends the turn without it.
pub(crate) const NOTICE_GRACE: Duration = Duration::from_millis(1500);

/// How long one startup step (`initialize`, `session/new`, the first mode/model) may go
/// unanswered before the start fails: a process that starts but never reaches its ready
/// state is the spawn-stall shape of a silent agent, and must not hold the thread forever.
/// Generous, so a slow first start is not killed; `authenticate` is not bounded by it,
/// because signing in waits on the person.
pub(crate) const STARTUP_TIMEOUT: Duration = Duration::from_secs(120);

/// `future`'s answer, or `None` when `limit` passes with no answer (`None` waits as long
/// as the agent takes). Dropping the future on expiry is the caller's cue to end the
/// connection, which kills the stalled process with it.
pub(crate) async fn within<T>(limit: Option<Duration>, future: impl Future<Output = T>) -> Option<T> {
    match limit {
        Some(limit) => tokio::time::timeout(limit, future).await.ok(),
        None => Some(future.await),
    }
}

/// How long a prompt may make no real progress before it fails: no assistant output, no tool
/// activity and nothing waiting on the user. Generous, so a slow model thinking in silence is
/// not killed; housekeeping updates do not count as progress (see the update handler).
pub(crate) const DEFAULT_INACTIVITY: Duration = Duration::from_secs(15 * 60);
/// Pins the watchdog limit in seconds, for slow local models and field diagnosis.
/// A pinned value wins over the user's setting and the flavor default: `0` turns
/// the watchdog off. An unreadable or absurd value (over about a year, which
/// would disable the watchdog by accident) pins nothing, so the setting and
/// the flavor default decide as usual.
pub(crate) const INACTIVITY_ENV: &str = "KOKO_TURN_IDLE_TIMEOUT_SECS";
/// The longest pin [`INACTIVITY_ENV`] may set: about a year.
const MAX_INACTIVITY_SECS: u64 = 365 * 24 * 60 * 60;

/// The watchdog limit `raw` pins, when it pins one: `Some(None)` is a pinned
/// off, `Some(Some(limit))` a pinned bound, `None` no pin at all.
fn inactivity_pin(raw: Option<&str>) -> Option<Option<Duration>> {
    match raw.map(str::trim).filter(|raw| !raw.is_empty()).map(str::parse::<u64>) {
        Some(Ok(0)) => Some(None),
        Some(Ok(secs)) if secs <= MAX_INACTIVITY_SECS => Some(Some(Duration::from_secs(secs))),
        _ => None,
    }
}

/// A session's waits. Tests shorten them through the session's env (`KOKO_TEST_ACP_*_MS`), since a
/// real agent child runs on real time.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Timings {
    /// Quiet after a replay chunk that counts as a finished load; `None` waits for the answer.
    pub(crate) replay_idle: Option<Duration>,
    /// The longest wait for `session/load`; `None` waits as long as the agent takes.
    pub(crate) load_timeout: Option<Duration>,
    /// How long `session/load` may make no replay progress before it fails as wedged;
    /// `None` only for a flavor whose total load bound already covers silence.
    pub(crate) load_stall: Option<Duration>,
    pub(crate) cancel_grace: Duration,
    /// The longest one startup step may go unanswered; `None` waits as long as the agent takes.
    pub(crate) startup: Option<Duration>,
    /// The provider default a prompt's idle-bound setting resolves against: fail a prompt
    /// that makes no real progress for this long unless the setting names a fixed bound or
    /// turns the watchdog off; `None` never fails it for silence on the default.
    pub(crate) inactivity: Option<Duration>,
    /// The [`INACTIVITY_ENV`] pin for this session, when one is set and readable.
    /// It wins over the setting and the provider default alike.
    pub(crate) inactivity_pin: Option<Option<Duration>>,
}

#[cfg(test)]
pub(crate) const TEST_REPLAY_IDLE_MS: &str = "KOKO_TEST_ACP_REPLAY_IDLE_MS";
#[cfg(test)]
pub(crate) const TEST_CANCEL_GRACE_MS: &str = "KOKO_TEST_ACP_CANCEL_GRACE_MS";
#[cfg(test)]
pub(crate) const TEST_STARTUP_MS: &str = "KOKO_TEST_ACP_STARTUP_MS";

impl Timings {
    pub(crate) fn for_session<F: crate::acp::AcpFlavor>(config: &SessionConfig) -> Self {
        // The session's own environment wins over the daemon's, so one account can carry a
        // longer budget for a slow local model without changing every session.
        let idle = config.env.get(INACTIVITY_ENV).cloned().or_else(|| std::env::var(INACTIVITY_ENV).ok());
        let timings = Self {
            replay_idle: F::REPLAY_IDLE,
            load_timeout: F::LOAD_TIMEOUT,
            load_stall: F::LOAD_STALL,
            cancel_grace: CANCEL_GRACE,
            startup: F::STARTUP_TIMEOUT,
            inactivity: F::INACTIVITY_LIMIT,
            inactivity_pin: inactivity_pin(idle.as_deref()),
        };
        #[cfg(test)]
        let timings = {
            let ms = |key: &str| config.env.get(key).and_then(|ms| ms.parse().ok()).map(Duration::from_millis);
            Self {
                // Only a flavor that has a quiet rule can shorten it.
                replay_idle: timings.replay_idle.map(|idle| ms(TEST_REPLAY_IDLE_MS).unwrap_or(idle)),
                load_timeout: timings.load_timeout,
                load_stall: timings.load_stall,
                cancel_grace: ms(TEST_CANCEL_GRACE_MS).unwrap_or(timings.cancel_grace),
                startup: ms(TEST_STARTUP_MS).map(Some).unwrap_or(timings.startup),
                inactivity: timings.inactivity,
                inactivity_pin: timings.inactivity_pin,
            }
        };
        timings
    }

    /// One prompt's idle bound: the env pin when there is one, else the
    /// setting as it stood when the prompt was sent, resolved against the
    /// provider default.
    pub(crate) fn inactivity_for(&self, setting: AcpIdleLimit) -> Option<Duration> {
        self.inactivity_pin.unwrap_or_else(|| setting.resolve(self.inactivity))
    }
}

/// How long a held turn's agent must stay quiet after its reply closed before the turn ends.
pub(crate) const HOLD_QUIET: Duration = Duration::from_secs(3);
/// How long a reply the agent opened by itself may stay quiet without closing before the turn ends anyway.
pub(crate) const OPEN_REPLY_QUIET: Duration = Duration::from_secs(120);
/// How long a completed prompt is held for work that outlives it while the agent says nothing at all: a
/// completion that never comes must not hold the turn (and the messages queued behind it) for good. The
/// agent's later reply to the work is then a turn of its own.
pub(crate) const OUTLIVING_QUIET: Duration = Duration::from_secs(30 * 60);
/// How often a held or watched turn looks at what the agent is doing.
const WATCH_TICK: Duration = Duration::from_millis(250);
/// A tick this much later than asked means the host slept: that is not the agent's silence.
const HOST_SLEEP_TOLERANCE: Duration = Duration::from_secs(10);

/// What the agent is doing, as its updates say. The update handler writes it; a prompt's wait reads it.
#[derive(Debug)]
pub(crate) struct Activity {
    /// A prompt, or a reply the agent started by itself, is open.
    pub(crate) turn_open: bool,
    /// The open turn is a reply the agent started with no prompt open.
    pub(crate) background: bool,
    /// Running tool calls, and whether each goes on after its prompt answers (a backgrounded command).
    pub(crate) tools: HashMap<String, bool>,
    /// Tool calls announced in the open turn, running or done.
    seen_tools: HashSet<String>,
    /// Tool calls from turns that already ended. A late update naming one is
    /// stale: it must not refresh or pause the current turn's watchdog, or a
    /// tool whose completion never came would hold every later turn open.
    stale_tools: HashSet<String>,
    /// Output arrived after the agent last closed a reply (with `usage_update`, or a prompt's answer).
    pub(crate) reply_open: bool,
    /// Cards waiting for the user.
    pub(crate) cards: usize,
    /// The agent's last real progress, or the last moment waiting on a tool or a card counted as
    /// progress. Housekeeping updates (mode, commands, usage, session info) never move this.
    pub(crate) last_progress: tokio::time::Instant,
    /// The agent's last real progress or answered card: only the agent moves this.
    pub(crate) last_heard: tokio::time::Instant,
}

impl Activity {
    pub(crate) fn new() -> Self {
        Self {
            turn_open: false,
            background: false,
            tools: HashMap::new(),
            seen_tools: HashSet::new(),
            stale_tools: HashSet::new(),
            reply_open: false,
            cards: 0,
            last_progress: tokio::time::Instant::now(),
            last_heard: tokio::time::Instant::now(),
        }
    }

    /// The agent made real progress: output, a plan, or tool activity.
    pub(crate) fn progressed(&mut self) {
        self.last_progress = tokio::time::Instant::now();
        self.last_heard = self.last_progress;
    }

    /// A tool call the agent announced in this turn. A fresh announcement
    /// makes even a reused id current again; only updates can be stale.
    pub(crate) fn tool_announced(&mut self, id: &str, outlives: Option<bool>) {
        self.stale_tools.remove(id);
        self.seen_tools.insert(id.to_owned());
        match outlives {
            Some(outlives) => {
                self.tools.insert(id.to_owned(), outlives);
            }
            None => {
                self.tools.remove(id);
            }
        }
    }

    /// Whether an update names a tool from an earlier turn that this turn
    /// never announced: stale, so it neither counts as progress nor pauses
    /// the watchdog as a running tool.
    pub(crate) fn is_stale_tool(&self, id: &str) -> bool {
        self.stale_tools.contains(id) && !self.seen_tools.contains(id)
    }

    /// An update for a current tool: `Some(outlives)` while it runs, `None`
    /// once it completed or failed.
    pub(crate) fn tool_updated(&mut self, id: &str, outlives: Option<bool>) {
        self.seen_tools.insert(id.to_owned());
        match outlives {
            Some(outlives) => {
                self.tools.entry(id.to_owned()).or_insert(outlives);
            }
            None => {
                self.tools.remove(id);
            }
        }
    }

    /// The turn ended: its tools stop pausing the watchdog, and their ids
    /// stay known so a late update for one reads as stale, not as work.
    pub(crate) fn end_turn_tools(&mut self) {
        self.tools.clear();
        // Bounded: only recent turns matter, a very late update for a
        // forgotten id is indistinguishable from a new tool anyway.
        if self.stale_tools.len() > 1024 {
            self.stale_tools.clear();
        }
        self.stale_tools.extend(self.seen_tools.drain());
    }

    fn outliving(&self) -> bool {
        self.tools.values().any(|outlives| *outlives)
    }

    /// Waiting on a tool or on the user is not silence.
    fn busy(&self) -> bool {
        !self.tools.is_empty() || self.cards > 0
    }

    /// A held turn can end: nothing outlives it, nobody is asked, and its last reply closed (or never closes).
    fn released(&self, now: tokio::time::Instant) -> bool {
        if self.cards > 0 {
            return false;
        }
        if self.outliving() {
            return now.saturating_duration_since(self.last_heard) >= OUTLIVING_QUIET;
        }
        let quiet = now.saturating_duration_since(self.last_progress);
        if self.reply_open { quiet >= OPEN_REPLY_QUIET } else { quiet >= HOLD_QUIET }
    }
}

/// What, besides the prompt's answer, ends a turn: work that outlives the prompt holds it open, and an
/// agent that goes silent for too long fails it.
pub(crate) struct Watch<'a> {
    pub(crate) activity: &'a std::sync::Mutex<Activity>,
    /// Hold a completed prompt while a tool that outlives it runs, until the agent's reply to it closes.
    pub(crate) holds: bool,
    /// Fail a prompt whose agent says nothing (and runs no tool, and asks nothing) for this long.
    pub(crate) inactivity: Option<Duration>,
    /// The turn's end when the agent went silent, told how long it was silent.
    pub(crate) silent: &'a (dyn Fn(Duration) -> DriverEvent + Sync),
    /// The turn starts held: a reply the agent started by itself, ended by this event once it closes.
    pub(crate) held: Option<DriverEvent>,
}

impl Watch<'_> {
    fn lock(&self) -> std::sync::MutexGuard<'_, Activity> {
        self.activity.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Whether a prompt reported usage: any counter, or a cost. All zero reads as not reported, so a
/// turn no prompt reported on stays unavailable instead of reading as a measured zero.
fn reported(usage: &Usage, cost_usd: Option<f64>) -> bool {
    *usage != Usage::default() || cost_usd.is_some()
}

/// Note one replaced prompt's coverage beside the turn's running `extra`.
fn note_prompt(usage: &Usage, cost_usd: Option<f64>, missing: &mut bool, seen: &mut bool) {
    if reported(usage, cost_usd) {
        *seen = true;
    } else {
        *missing = true;
    }
}

/// `event` with the replaced prompts' `extra` added to its usage, when it is a turn's completion.
/// A steered turn only some prompts reported usage for is partial: the figures cover part of it.
/// No prompt reporting at all leaves the turn unavailable, not partial.
fn with_usage(mut event: DriverEvent, extra: &Usage, extra_missing: bool, extra_seen: bool) -> DriverEvent {
    if let DriverEvent::TurnCompleted { usage, cost_usd, partial, .. } = &mut event {
        let missing = extra_missing || !reported(usage, *cost_usd);
        let seen = extra_seen || reported(usage, *cost_usd);
        usage.add(extra);
        if missing && seen {
            *partial = true;
        }
    }
    event
}

/// A turn the agent never settled, ended as interrupted with the usage in hand.
fn interrupted(started: std::time::Instant, extra: &Usage, held: Option<&DriverEvent>) -> DriverEvent {
    let mut usage = extra.clone();
    if let Some(DriverEvent::TurnCompleted { usage: held, .. }) = held {
        usage.add(held);
    }
    DriverEvent::TurnCompleted {
        stop_reason: StopReason::Interrupted,
        usage,
        cost_usd: None,
        duration_ms: started.elapsed().as_millis() as u64,
        anchors: Default::default(),
        partial: true,
    }
}

/// What a session handle asks its worker to do.
pub(crate) enum SessionCommand {
    Prompt {
        blocks: Vec<ContentBlock>,
        /// The idle-progress setting as it stood when this turn was sent; a later
        /// setting change applies to the next turn, never this one. The worker
        /// resolves it against the session's provider default.
        idle_limit: AcpIdleLimit,
    },
    /// Carry the running turn on with these blocks, sent as the next prompt (agents that steer that way).
    Steer {
        blocks: Vec<ContentBlock>,
        reply: oneshot::Sender<Result<()>>,
    },
    /// Put a message in the running turn through the agent's own method (`AcpFlavor::INTERJECTS`).
    Interject {
        id: String,
        text: String,
        reply: oneshot::Sender<Result<()>>,
    },
    Cancel,
    /// `session/set_mode` to `id`; Koko's own policy follows `mode` when the flavor says so.
    SetMode {
        mode: PermissionMode,
        id: &'static str,
        reply: oneshot::Sender<Result<()>>,
    },
    /// `session/set_config_option`: the model, or a flavor's effort option.
    SetConfig {
        id: String,
        value: String,
        reply: oneshot::Sender<Result<()>>,
    },
    Close,
}

/// An agent's own "this prompt is done" notice, for a prompt whose `session/prompt` never answers.
pub(crate) trait Completion: Send + 'static {
    /// The prompt it names. Only a notice naming the running prompt settles it.
    fn prompt_id(&self) -> Option<&str>;
    /// The turn's end, `duration_ms` after it started.
    fn event(&self, duration_ms: u64) -> DriverEvent;
}

/// For a flavor whose agent sends no completion notices.
impl Completion for std::convert::Infallible {
    fn prompt_id(&self) -> Option<&str> {
        match *self {}
    }
    fn event(&self, _duration_ms: u64) -> DriverEvent {
        match *self {}
    }
}

/// A prompt's answer, already as the turn's end.
pub(crate) type PromptAnswer<'a> = Pin<Box<dyn Future<Output = DriverEvent> + Send + 'a>>;

/// What the prompt's wait can do to the agent.
pub(crate) trait PromptControl<'a> {
    /// Send `session/cancel`.
    fn cancel(&mut self);
    /// Send `blocks` as the next prompt, which carries the turn on: its id and its answer. `None` when
    /// this agent doesn't steer that way.
    fn steer(&mut self, _blocks: Vec<ContentBlock>) -> Option<(String, PromptAnswer<'a>)> {
        None
    }
    /// Put `text` in the running turn, and `reply` once the agent has taken it (or not).
    fn interject(&mut self, _id: String, _text: String, reply: oneshot::Sender<Result<()>>) {
        let _ = reply.send(Err(DriverError::SteerFallback));
    }
}

impl<F: FnMut()> PromptControl<'_> for F {
    fn cancel(&mut self) {
        self()
    }
}

/// How a prompt's wait ended.
pub(crate) struct Settled {
    pub(crate) event: DriverEvent,
    /// Stop once this turn has ended: Koko closed the session (or dropped its handle)
    /// meanwhile, or the agent ignored the watchdog's cancel and cannot be trusted with
    /// the next prompt, so ending the session lets the next message restart it.
    pub(crate) close: bool,
    /// A prompt sent while the agent was replying by itself: it ends that reply and is sent
    /// next, with the idle-bound setting it was sent with.
    pub(crate) next: Option<(Vec<ContentBlock>, AcpIdleLimit)>,
}

/// Wait for one prompt to end. `answer` is its `session/prompt` response, already as the turn's end.
/// The agent's own completion notice settles it only when it names this `prompt_id`: a notice without
/// one, a late one for an earlier prompt or a background task's wake would end this turn early and leave
/// its real output with no turn open. Cancel cancels; Close, or a closed command channel, cancels once
/// and is not polled again. After the first cancel the agent has `grace` to answer; then the turn ends
/// as interrupted anyway, so an agent that ignores the cancel can't hold the turn (or, after Close, its
/// process) open. A steer sends the next prompt, whose answer (or notice) then ends the turn instead.
#[cfg(test)]
pub(crate) async fn settle_prompt<'a, C: Completion>(
    answer: impl Future<Output = DriverEvent> + Send + 'a,
    prompt_id: &str,
    started: std::time::Instant,
    completions: &mut mpsc::Receiver<C>,
    commands: &mut mpsc::Receiver<SessionCommand>,
    grace: Duration,
    control: impl PromptControl<'a>,
) -> Settled {
    settle_watched(answer, prompt_id, started, completions, commands, grace, control, None).await
}

/// [`settle_prompt`], and what `watch` adds: a completed prompt stays open while work that outlives it
/// runs, a prompt whose agent goes silent fails, and a turn can start held (a reply the agent began by
/// itself). A silent prompt is cancelled first and given `grace` to settle: an agent that answers
/// keeps its session, one that ignores the cancel ends it, so the next message restarts the agent
/// instead of queueing behind a wedged process. The answers of prompts a steer replaced still count
/// their usage towards the turn.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn settle_watched<'a, C: Completion>(
    answer: impl Future<Output = DriverEvent> + Send + 'a,
    prompt_id: &str,
    started: std::time::Instant,
    completions: &mut mpsc::Receiver<C>,
    commands: &mut mpsc::Receiver<SessionCommand>,
    grace: Duration,
    mut control: impl PromptControl<'a>,
    mut watch: Option<Watch<'_>>,
) -> Settled {
    let mut answer: PromptAnswer<'a> = Box::pin(answer);
    let mut prompt_id = prompt_id.to_owned();
    let mut close = false;
    let mut cancelled = false;
    // The watchdog fired and cancelled the prompt: how long the agent had been silent.
    // The turn fails either way; whether the session survives depends on the agent
    // settling its prompt within the cancel grace.
    let mut silent_for: Option<Duration> = None;
    let mut deadline = std::pin::pin!(tokio::time::sleep(grace));
    // A reply the agent started by itself: there is no prompt to answer, and a prompt ends it.
    let background = watch.as_ref().is_some_and(|watch| watch.held.is_some());
    let mut held: Option<DriverEvent> = watch.as_mut().and_then(|watch| watch.held.take());
    if held.is_some() {
        answer = Box::pin(std::future::pending());
    }
    // Answers of prompts a steer replaced: they still cost tokens.
    let mut superseded = futures::stream::FuturesUnordered::<PromptAnswer<'a>>::new();
    let mut extra = Usage::default();
    let mut extra_missing = false;
    let mut extra_seen = false;
    let watching = watch.as_ref().is_some_and(|watch| watch.holds || watch.inactivity.is_some());
    let mut tick = tokio::time::interval(WATCH_TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_tick = tokio::time::Instant::now();
    loop {
        tokio::select! {
            event = &mut answer, if held.is_none() => {
                // The agent settled its prompt after the watchdog's cancel: the turn
                // still fails as silent, but the session can be trusted again.
                if let (Some(silent_for), Some(watch)) = (silent_for, watch.as_ref()) {
                    return Settled { event: (watch.silent)(silent_for), close, next: None };
                }
                let hold = watch.as_ref().filter(|watch| watch.holds).is_some_and(|watch| {
                    let mut activity = watch.lock();
                    // The answer closes the agent's reply; what it says after this is its reply to the work.
                    activity.reply_open = false;
                    activity.outliving()
                });
                if hold && !cancelled && matches!(event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. }) {
                    held = Some(event);
                    answer = Box::pin(std::future::pending());
                    continue;
                }
                return Settled { event: with_usage(event, &extra, extra_missing, extra_seen), close, next: None };
            }
            Some(event) = superseded.next(), if !superseded.is_empty() => {
                if let DriverEvent::TurnCompleted { usage, cost_usd, .. } = &event {
                    note_prompt(usage, *cost_usd, &mut extra_missing, &mut extra_seen);
                    extra.add(usage);
                }
            }
            Some(complete) = completions.recv() => {
                if held.is_none() && complete.prompt_id() == Some(prompt_id.as_str()) {
                    if let (Some(silent_for), Some(watch)) = (silent_for, watch.as_ref()) {
                        return Settled { event: (watch.silent)(silent_for), close, next: None };
                    }
                    let notice = complete.event(started.elapsed().as_millis() as u64);
                    // The answer usually follows at once, and only it carries the usage and the context size.
                    let event = match (&notice, cancelled) {
                        (DriverEvent::TurnCompleted { .. }, false) => {
                            tokio::time::timeout(NOTICE_GRACE, &mut answer).await.unwrap_or(notice)
                        }
                        _ => notice,
                    };
                    return Settled { event: with_usage(event, &extra, extra_missing, extra_seen), close, next: None };
                }
            }
            now = tick.tick(), if watching && !cancelled => {
                let Some(watch) = watch.as_ref() else { continue };
                let mut activity = watch.lock();
                // A late tick is the host waking from sleep, not the agent's silence.
                let slept = now.saturating_duration_since(last_tick) > WATCH_TICK + HOST_SLEEP_TOLERANCE;
                if slept || activity.busy() {
                    activity.last_progress = now;
                }
                if slept {
                    activity.last_heard = now;
                }
                last_tick = now;
                if let Some(event) = held.as_ref() {
                    if activity.released(now) {
                        drop(activity);
                        let mut event = with_usage(event.clone(), &extra, extra_missing, extra_seen);
                        if let DriverEvent::TurnCompleted { duration_ms, .. } = &mut event {
                            *duration_ms = started.elapsed().as_millis() as u64;
                        }
                        return Settled { event, close, next: None };
                    }
                } else if let Some(limit) = watch.inactivity
                    && now.saturating_duration_since(activity.last_progress) >= limit
                {
                    silent_for = Some(now.saturating_duration_since(activity.last_progress));
                    drop(activity);
                    tracing::warn!(idle_secs = limit.as_secs(), "failing a turn that made no progress");
                    control.cancel();
                    cancelled = true;
                    deadline.as_mut().reset(tokio::time::Instant::now() + grace);
                }
            }
            () = &mut deadline, if cancelled => {
                // The agent ignored the watchdog's cancel too: fail the turn and end
                // the session, so the next message restarts the agent (the daemon
                // resumes the conversation) instead of prompting a wedged process
                // whose previous prompt is still open.
                if let (Some(silent_for), Some(watch)) = (silent_for, watch.as_ref()) {
                    return Settled { event: (watch.silent)(silent_for), close: true, next: None };
                }
                let event = interrupted(started, &extra, held.as_ref());
                return Settled { event, close, next: None };
            }
            command = commands.recv(), if !close => {
                match command {
                    // Stop while the watchdog's cancel is still pending is honored at
                    // once; the session still ends, since the agent has not settled.
                    Some(SessionCommand::Cancel) if silent_for.is_some() => {
                        let event = interrupted(started, &extra, held.as_ref());
                        return Settled { event, close: true, next: None };
                    }
                    Some(SessionCommand::Cancel) => control.cancel(),
                    Some(SessionCommand::Close) | None => {
                        control.cancel();
                        close = true;
                    }
                    // The agent's own reply ends here; the prompt goes next as a turn of its own.
                    Some(SessionCommand::Prompt { blocks, idle_limit }) if background && held.is_some() && !cancelled => {
                        let event = held.take().map(|event| with_usage(event, &extra, extra_missing, extra_seen)).expect("held");
                        return Settled { event, close, next: Some((blocks, idle_limit)) };
                    }
                    Some(SessionCommand::Prompt { .. }) => continue,
                    Some(SessionCommand::Steer { blocks, reply }) => {
                        // A stopping turn takes no more input: the daemon sends it as a follow-up.
                        let next = if cancelled { None } else { control.steer(blocks) };
                        let sent = match next {
                            Some((id, next)) => {
                                prompt_id = id;
                                let replaced = std::mem::replace(&mut answer, next);
                                match held.take() {
                                    // The held prompt already answered: its usage is in hand.
                                    Some(DriverEvent::TurnCompleted { usage, cost_usd, .. }) => {
                                        note_prompt(&usage, cost_usd, &mut extra_missing, &mut extra_seen);
                                        extra.add(&usage);
                                    }
                                    Some(_) => {}
                                    None => superseded.push(replaced),
                                }
                                Ok(())
                            }
                            None => Err(DriverError::SteerFallback),
                        };
                        let _ = reply.send(sent);
                        continue;
                    }
                    Some(SessionCommand::Interject { id, text, reply }) => {
                        if cancelled {
                            let _ = reply.send(Err(DriverError::SteerFallback));
                        } else {
                            control.interject(id, text, reply);
                        }
                        continue;
                    }
                    Some(SessionCommand::SetMode { reply, .. } | SessionCommand::SetConfig { reply, .. }) => {
                        let _ = reply.send(Err(DriverError::Protocol("busy".into())));
                        continue;
                    }
                }
                if !cancelled {
                    cancelled = true;
                    deadline.as_mut().reset(tokio::time::Instant::now() + grace);
                }
            }
        }
    }
}

/// How a `session/load` wait ended.
#[derive(Debug, PartialEq)]
pub(crate) enum LoadOutcome<T> {
    /// The agent answered.
    Answered(T),
    /// The agent replayed the conversation and then went quiet without answering.
    ReplayIdle,
    TimedOut,
}

/// Wait for `load`, but count it done once a replay has started and been quiet for `idle_gap`; give up after
/// `timeout`, or after `stall` with no replay progress (counted from the wait's start until the
/// first replay chunk). `None` for any of them turns that rule off.
pub(crate) async fn await_session_load<T>(
    load: impl Future<Output = T>,
    last_replay: &std::sync::Mutex<Option<tokio::time::Instant>>,
    idle_gap: Option<Duration>,
    timeout: Option<Duration>,
    stall: Option<Duration>,
) -> LoadOutcome<T> {
    let started = tokio::time::Instant::now();
    let mut load = std::pin::pin!(load);
    let mut deadline = std::pin::pin!(async {
        match timeout {
            Some(timeout) => tokio::time::sleep(timeout).await,
            None => std::future::pending().await,
        }
    });
    let mut tick = tokio::time::interval(Duration::from_millis(50));
    loop {
        tokio::select! {
            answered = &mut load => return LoadOutcome::Answered(answered),
            _ = &mut deadline => return LoadOutcome::TimedOut,
            _ = tick.tick() => {
                let last = last_replay.lock().ok().and_then(|last| *last);
                if idle_gap.is_some_and(|gap| last.is_some_and(|last| last.elapsed() >= gap)) {
                    return LoadOutcome::ReplayIdle;
                }
                if stall.is_some_and(|stall| last.unwrap_or(started).elapsed() >= stall) {
                    return LoadOutcome::TimedOut;
                }
            }
        }
    }
}

pub(crate) fn stop_reason(acp: AcpStop) -> StopReason {
    match acp {
        AcpStop::EndTurn => StopReason::Completed,
        AcpStop::MaxTokens => StopReason::MaxTurns,
        AcpStop::MaxTurnRequests => StopReason::MaxTurns,
        AcpStop::Cancelled => StopReason::Interrupted,
        _ => StopReason::Completed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn_end(duration_ms: u64) -> DriverEvent {
        DriverEvent::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms,
            anchors: Default::default(),
            partial: false,
        }
    }

    struct Steering<'s> {
        steered: &'s std::cell::Cell<u32>,
        next: Option<oneshot::Receiver<()>>,
        next_usage: u64,
    }

    impl<'a> PromptControl<'a> for Steering<'_> {
        fn cancel(&mut self) {}
        fn steer(&mut self, _blocks: Vec<ContentBlock>) -> Option<(String, PromptAnswer<'a>)> {
            self.steered.set(self.steered.get() + 1);
            let next = self.next.take()?;
            let next_usage = self.next_usage;
            Some((
                "koko-steer".into(),
                Box::pin(async move {
                    let _ = next.await;
                    let mut event = turn_end(9);
                    if let DriverEvent::TurnCompleted { usage, .. } = &mut event {
                        usage.input_tokens = next_usage;
                    }
                    event
                }),
            ))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn replay_progress_resets_the_load_stall_bound() {
        // A replay longer than the stall bound in total, with no silent gap reaching it,
        // is a big conversation, not a wedge: the answer still lands.
        let stall = Duration::from_secs(900);
        let last = std::sync::Arc::new(std::sync::Mutex::new(None));
        let replaying = last.clone();
        tokio::spawn(async move {
            for _ in 0..3 {
                tokio::time::sleep(Duration::from_secs(600)).await;
                *replaying.lock().unwrap() = Some(tokio::time::Instant::now());
            }
        });
        let late = async {
            tokio::time::sleep(Duration::from_secs(2000)).await;
            7
        };
        assert_eq!(await_session_load(late, &last, None, None, Some(stall)).await, LoadOutcome::Answered(7));

        // The same bound with progress that stops: the load fails one stall after the
        // last replay chunk, not one stall after the wait began.
        let last = std::sync::Mutex::new(Some(tokio::time::Instant::now()));
        let started = tokio::time::Instant::now();
        assert_eq!(await_session_load(std::future::pending::<()>(), &last, None, None, Some(stall)).await, LoadOutcome::TimedOut);
        assert!(started.elapsed() >= stall);
    }

    #[tokio::test(start_paused = true)]
    async fn a_steer_carries_the_turn_on_until_the_next_prompt_ends() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let (steer_tx, steer_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();
        commands_tx.send(SessionCommand::Steer { blocks: vec![], reply: steer_tx }).await.unwrap();
        let steered = std::cell::Cell::new(0);
        let control = Steering { steered: &steered, next: Some(done_rx), next_usage: 0 };
        let started = std::time::Instant::now();
        // The first prompt would answer at once, but the steer replaced it.
        let first = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            turn_end(1)
        };
        let wait = settle_prompt(first, "koko-first", started, &mut completions, &mut commands, CANCEL_GRACE, control);
        let mut wait = std::pin::pin!(wait);
        assert!(tokio::time::timeout(Duration::from_secs(10), &mut wait).await.is_err(), "the first answer no longer ends the turn");
        assert!(matches!(steer_rx.await, Ok(Ok(()))));
        done_tx.send(()).unwrap();
        let settled = wait.await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { duration_ms: 9, .. }), "{:?}", settled.event);
        assert_eq!(steered.get(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_steered_turn_reads_partial_only_when_some_prompts_reported_usage() {
        // (first prompt, steered prompt, recorded, partial): mixed coverage is partial, no
        // coverage stays unavailable (zero, not partial), full coverage sums and is complete.
        for (first_usage, next_usage, recorded, partial) in [(5, 0, 5, true), (0, 7, 7, true), (0, 0, 0, false), (5, 7, 12, false)] {
            let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
            let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
            let (steer_tx, steer_rx) = oneshot::channel();
            let (done_tx, done_rx) = oneshot::channel();
            commands_tx.send(SessionCommand::Steer { blocks: vec![], reply: steer_tx }).await.unwrap();
            let steered = std::cell::Cell::new(0);
            let control = Steering { steered: &steered, next: Some(done_rx), next_usage };
            let started = std::time::Instant::now();
            let first = async move {
                tokio::time::sleep(Duration::from_secs(1)).await;
                completed(first_usage)
            };
            let wait = settle_prompt(first, "koko-first", started, &mut completions, &mut commands, CANCEL_GRACE, control);
            let mut wait = std::pin::pin!(wait);
            assert!(tokio::time::timeout(Duration::from_secs(10), &mut wait).await.is_err(), "the steered prompt ends the turn");
            assert!(matches!(steer_rx.await, Ok(Ok(()))));
            done_tx.send(()).unwrap();
            let settled = wait.await;
            assert!(
                matches!(
                    &settled.event,
                    DriverEvent::TurnCompleted { usage, partial: got, .. } if usage.input_tokens == recorded && *got == partial
                ),
                "first {first_usage}, next {next_usage}: {:?}",
                settled.event
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_agent_that_does_not_steer_or_a_stopping_turn_hands_the_input_back() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let (steer_tx, steer_rx) = oneshot::channel();
        commands_tx.send(SessionCommand::Steer { blocks: vec![], reply: steer_tx }).await.unwrap();
        let started = std::time::Instant::now();
        let wait = settle_prompt(std::future::pending(), "koko-now", started, &mut completions, &mut commands, CANCEL_GRACE, || {});
        let _ = tokio::time::timeout(Duration::from_secs(1), wait).await;
        assert!(matches!(steer_rx.await, Ok(Err(DriverError::SteerFallback))));

        // Once Stop was sent, a steer isn't sent to the agent.
        let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let (steer_tx, steer_rx) = oneshot::channel();
        commands_tx.send(SessionCommand::Cancel).await.unwrap();
        commands_tx.send(SessionCommand::Steer { blocks: vec![], reply: steer_tx }).await.unwrap();
        let steered = std::cell::Cell::new(0);
        let control = Steering { steered: &steered, next: None, next_usage: 0 };
        let settled =
            settle_prompt(std::future::pending(), "koko-now", started, &mut completions, &mut commands, CANCEL_GRACE, control).await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. }));
        assert!(matches!(steer_rx.await, Ok(Err(DriverError::SteerFallback))));
        assert_eq!(steered.get(), 0);
    }

    fn completed(input_tokens: u64) -> DriverEvent {
        DriverEvent::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage { input_tokens, ..Usage::default() },
            cost_usd: None,
            duration_ms: 0,
            anchors: Default::default(),
            partial: false,
        }
    }

    fn silent(_silent_for: Duration) -> DriverEvent {
        DriverEvent::turn_failed(koko_protocol::ProviderKind::Antigravity, "silent")
    }

    fn watch(activity: &std::sync::Mutex<Activity>, inactivity: Option<Duration>, held: Option<DriverEvent>) -> Option<Watch<'_>> {
        Some(Watch { activity, holds: true, inactivity, silent: &silent, held })
    }

    #[tokio::test(start_paused = true)]
    async fn a_prompt_whose_command_outlives_it_ends_once_the_reply_to_it_closes() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (_commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        activity.lock().unwrap().tools.insert("c1".into(), true);
        let started = std::time::Instant::now();
        let wait = settle_watched(
            async { completed(7) },
            "p",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, None, None),
        );
        let mut wait = std::pin::pin!(wait);
        assert!(tokio::time::timeout(Duration::from_secs(600), &mut wait).await.is_err(), "held while the command runs");
        {
            // The command ended and agy replied; its reply hasn't closed yet.
            let mut state = activity.lock().unwrap();
            state.tools.clear();
            state.reply_open = true;
            state.last_progress = tokio::time::Instant::now();
        }
        assert!(tokio::time::timeout(Duration::from_secs(60), &mut wait).await.is_err(), "held while the reply is open");
        {
            let mut state = activity.lock().unwrap();
            state.reply_open = false;
            state.last_progress = tokio::time::Instant::now();
        }
        let settled = wait.await;
        assert!(
            matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, ref usage, .. } if usage.input_tokens == 7)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_whose_end_never_comes_holds_its_prompt_only_while_agy_is_heard_from() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (_commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        activity.lock().unwrap().tools.insert("c1".into(), true);
        let started = std::time::Instant::now();
        let wait = settle_watched(
            async { completed(7) },
            "p",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, None, None),
        );
        let mut wait = std::pin::pin!(wait);
        assert!(tokio::time::timeout(OUTLIVING_QUIET / 2, &mut wait).await.is_err(), "held while the command may still run");
        // agy says something (its command's output, say): the hold starts over.
        activity.lock().unwrap().last_heard = tokio::time::Instant::now();
        assert!(tokio::time::timeout(OUTLIVING_QUIET - Duration::from_secs(60), &mut wait).await.is_err());
        // Then nothing, and the command's end never comes: the turn ends anyway.
        let settled = tokio::time::timeout(Duration::from_secs(120), &mut wait).await.expect("a missed completion can't hold the turn");
        assert!(
            matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, ref usage, .. } if usage.input_tokens == 7)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_that_never_closes_still_ends_and_stop_ends_a_held_turn() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        activity.lock().unwrap().reply_open = true;
        let started = std::time::Instant::now();
        // A reply agy started by itself, which never sends its closing usage.
        let settled = settle_watched(
            std::future::pending(),
            "",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, None, Some(completed(0))),
        )
        .await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. }));

        activity.lock().unwrap().tools.insert("c1".into(), true);
        commands_tx.send(SessionCommand::Cancel).await.unwrap();
        let cancels = std::cell::Cell::new(0);
        let settled = settle_watched(
            std::future::pending(),
            "",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || cancels.set(cancels.get() + 1),
            watch(&activity, None, Some(completed(0))),
        )
        .await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. }));
        assert_eq!(cancels.get(), 1);

        // A prompt sent during a reply agy started ends that reply and goes next.
        commands_tx.send(SessionCommand::Prompt { blocks: vec![], idle_limit: AcpIdleLimit::default() }).await.unwrap();
        let settled = settle_watched(
            std::future::pending(),
            "",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, None, Some(completed(0))),
        )
        .await;
        assert!(settled.next.is_some() && matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_prompt_fails_but_waiting_on_a_tool_the_user_or_a_sleeping_host_does_not() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (_commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        let limit = Duration::from_secs(60);
        let started = std::time::Instant::now();
        let cancels = std::cell::Cell::new(0);
        activity.lock().unwrap().cards = 1;
        let wait = settle_watched(
            std::future::pending(),
            "p",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || cancels.set(cancels.get() + 1),
            watch(&activity, Some(limit), None),
        );
        let mut wait = std::pin::pin!(wait);
        assert!(tokio::time::timeout(Duration::from_secs(300), &mut wait).await.is_err(), "a card waiting for the user is not silence");
        {
            // The user answered; agy runs a long command that prints nothing.
            let mut state = activity.lock().unwrap();
            state.cards = 0;
            state.tools.insert("c1".into(), false);
            state.last_progress = tokio::time::Instant::now();
        }
        assert!(tokio::time::timeout(Duration::from_secs(300), &mut wait).await.is_err(), "a running tool is not silence");
        {
            let mut state = activity.lock().unwrap();
            state.tools.clear();
            state.last_progress = tokio::time::Instant::now();
        }
        // The host sleeps for longer than the limit: one late tick, not silence.
        tokio::time::advance(Duration::from_secs(600)).await;
        assert!(tokio::time::timeout(Duration::from_secs(30), &mut wait).await.is_err(), "a host that slept is not silence");
        let settled = wait.await;
        assert!(matches!(&settled.event, DriverEvent::TurnFailed { error, .. } if error == "silent"));
        assert_eq!(cancels.get(), 1);
        assert!(settled.close, "an agent that ignores the cancel loses its session");
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_agent_that_settles_after_the_cancel_keeps_its_session() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (_commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        let cancels = std::cell::Cell::new(0);
        // Silent past the 60s bound, then answers the cancel inside the grace.
        let wait = settle_watched(
            async {
                tokio::time::sleep(Duration::from_secs(62)).await;
                completed(0)
            },
            "p",
            std::time::Instant::now(),
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || cancels.set(cancels.get() + 1),
            watch(&activity, Some(Duration::from_secs(60)), None),
        );
        let settled = wait.await;
        assert!(matches!(&settled.event, DriverEvent::TurnFailed { error, .. } if error == "silent"), "{:?}", settled.event);
        assert_eq!(cancels.get(), 1);
        assert!(!settled.close, "the agent settled, so the session stays usable");
    }

    #[tokio::test(start_paused = true)]
    async fn stop_during_the_watchdog_cancel_ends_the_turn_and_the_session() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        let wait = settle_watched(
            std::future::pending(),
            "p",
            std::time::Instant::now(),
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, Some(Duration::from_secs(60)), None),
        );
        let mut wait = std::pin::pin!(wait);
        // The watchdog fires at the bound; Stop lands inside the cancel grace.
        assert!(tokio::time::timeout(Duration::from_secs(62), &mut wait).await.is_err(), "waiting out the grace");
        commands_tx.send(SessionCommand::Cancel).await.unwrap();
        let settled = wait.await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. }), "{:?}", settled.event);
        assert!(settled.close, "the agent never settled, so the session ends");
    }

    #[test]
    fn a_tool_from_an_ended_turn_is_stale_until_announced_again() {
        let mut activity = Activity::new();
        activity.tool_updated("t1", Some(false));
        activity.tool_announced("t2", Some(true));
        assert!(!activity.is_stale_tool("t1"), "announced this turn");
        activity.end_turn_tools();
        assert!(activity.tools.is_empty(), "ended tools stop pausing the watchdog");
        assert!(activity.is_stale_tool("t1"), "a late update for t1 is stale");
        assert!(activity.is_stale_tool("t2"), "even a tool that outlived its prompt");
        assert!(!activity.is_stale_tool("t3"), "an unknown id is a new tool");
        // The agent announces the same id afresh: it is this turn's work again.
        activity.tool_announced("t1", Some(false));
        assert!(!activity.is_stale_tool("t1"));
        assert!(activity.tools.contains_key("t1"));
        activity.end_turn_tools();
        assert!(activity.is_stale_tool("t1"), "and stale again once that turn ends");
    }

    #[tokio::test(start_paused = true)]
    async fn steady_progress_keeps_a_long_turn_alive_past_the_bound() {
        let (_completions_tx, mut completions) = mpsc::channel::<std::convert::Infallible>(64);
        let (_commands_tx, mut commands) = mpsc::channel::<SessionCommand>(4);
        let activity = std::sync::Mutex::new(Activity::new());
        let started = std::time::Instant::now();
        // Progress every 30 seconds against a 60 second bound, for ten minutes:
        // the bound is on silence, never a wall-clock cap on the turn.
        let wait = settle_watched(
            async {
                tokio::time::sleep(Duration::from_secs(600)).await;
                completed(3)
            },
            "p",
            started,
            &mut completions,
            &mut commands,
            CANCEL_GRACE,
            || {},
            watch(&activity, Some(Duration::from_secs(60)), None),
        );
        let mut wait = std::pin::pin!(wait);
        for _ in 0..19 {
            assert!(tokio::time::timeout(Duration::from_secs(30), &mut wait).await.is_err(), "progressing, not silent");
            activity.lock().unwrap().last_progress = tokio::time::Instant::now();
        }
        let settled = wait.await;
        assert!(matches!(settled.event, DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. }), "{:?}", settled.event);
    }

    #[tokio::test(start_paused = true)]
    async fn a_startup_step_that_never_answers_gives_up_at_its_bound() {
        let limit = Some(Duration::from_secs(120));
        assert_eq!(within(limit, async { 7 }).await, Some(7), "an answered step is untouched");
        assert_eq!(
            within(limit, async {
                tokio::time::sleep(Duration::from_secs(600)).await;
                7
            })
            .await,
            None,
            "a stalled step gives up at the bound instead of holding the start forever"
        );
        assert_eq!(
            within(None, async {
                tokio::time::sleep(Duration::from_secs(600)).await;
                7
            })
            .await,
            Some(7),
            "no bound waits as long as the agent takes"
        );
    }

    #[test]
    fn the_idle_budget_can_be_pinned_but_not_broken_by_a_bad_value() {
        assert_eq!(inactivity_pin(None), None, "unset pins nothing");
        assert_eq!(inactivity_pin(Some("")), None);
        assert_eq!(inactivity_pin(Some("soon")), None, "unreadable pins nothing");
        assert_eq!(inactivity_pin(Some("-5")), None);
        assert_eq!(inactivity_pin(Some(" 3600 ")), Some(Some(Duration::from_secs(3600))));
        assert_eq!(inactivity_pin(Some("0")), Some(None), "zero pins the watchdog off");
        let year = MAX_INACTIVITY_SECS.to_string();
        assert_eq!(inactivity_pin(Some(&year)), Some(Some(Duration::from_secs(MAX_INACTIVITY_SECS))));
        let absurd = (MAX_INACTIVITY_SECS + 1).to_string();
        assert_eq!(inactivity_pin(Some(&absurd)), None, "over about a year pins nothing");
    }

    #[test]
    fn a_pinned_idle_budget_wins_over_the_setting_and_the_flavor_default() {
        let timings = |pin| Timings {
            replay_idle: None,
            load_timeout: None,
            load_stall: None,
            cancel_grace: CANCEL_GRACE,
            startup: None,
            inactivity: Some(DEFAULT_INACTIVITY),
            inactivity_pin: pin,
        };
        // A pinned off stays off even when the setting names a fixed bound,
        // and a pinned bound stays even when the setting turns it off.
        assert_eq!(timings(Some(None)).inactivity_for(AcpIdleLimit::FiveMinutes), None);
        assert_eq!(timings(Some(Some(Duration::from_secs(3600)))).inactivity_for(AcpIdleLimit::Off), Some(Duration::from_secs(3600)));
        // No pin: the setting resolves against the flavor default as before.
        assert_eq!(timings(None).inactivity_for(AcpIdleLimit::ProviderDefault), Some(DEFAULT_INACTIVITY));
        assert_eq!(timings(None).inactivity_for(AcpIdleLimit::Off), None);
    }
}
