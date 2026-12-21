//! Labs, "Compact in the background" (issue #386).
//!
//! A long thread used to stall when its context filled: the harness compacted at a
//! turn boundary, or mid-turn, while the person waited. With the switch on for a
//! harness, Koko prepares a compacted copy of the thread's provider session while
//! the thread keeps working, and moves the thread onto it when the next message
//! is sent.
//!
//! - **Start.** When a turn reports a context at or above
//!   `background_start_percent` of the known limit (the auto-compact threshold if
//!   one is set, else the window), Koko forks the session at a turn boundary
//!   ([`Anchor`]) into a second harness process and asks it to `/compact`. Claude
//!   Code keeps everything through the last finished turn ([`Cut::Through`]); Codex,
//!   OpenCode, Pi and OMP can only fork before a turn, so they keep everything
//!   before the last finished turn ([`Cut::Before`]) and that turn rides along as
//!   text at the switch. Either way a turn still running (its tool calls, parallel
//!   or not) never reaches the copy half-done, and the source session is never
//!   written to.
//! - **Check.** The copy must finish its compaction, report a new session id and,
//!   where the harness reports its size right away (Claude Code), come back at most
//!   [`MAX_AFTER_PERCENT`] of the source's size. The others report it only with
//!   their next reply: their own "Context compacted" is the check.
//! - **Switch.** At the next message ([`Orchestrator::switch_to_background_copy`])
//!   the copy replaces the thread's session if nothing made it stale: no rewind,
//!   edit, `/clear`, account or harness change, and no compaction of the source
//!   since the copy was cut. The exchanges after the cut ride in front of the
//!   message as text (provider copy only); one with an image or file, or more than
//!   [`MAX_TAIL_TURNS`] / [`MAX_TAIL_BYTES`], discards the copy instead.
//! - **Fallback.** Every unsafe case discards the copy
//!   (`BackgroundCompactionDiscarded`) and leaves the thread on its own session,
//!   where the harness compacts as it always did.
//! - **Rewind.** The switch event records the source session; a rewind that keeps
//!   a turn from before the switch resumes the source (`session_clear::session_for_rewind`).
//! - **Spend.** One copy per thread at a time, [`MAX_PREPARING`] across the daemon,
//!   none again on the same session until its context grew by [`REARM_PERCENT`] of
//!   the limit, and a [`PREPARE_TIMEOUT`]. Each copy's cost is recorded as usage and
//!   carried on the event that ends it.
//! - **Shutdown.** Copies being prepared are stopped and ready ones discarded; a
//!   daemon that stopped without that discards them when it starts again.
//!
//! Only harnesses that can fork a saved session at a turn boundary without touching
//! it take part ([`BACKGROUND_COMPACTION_HARNESSES`]): Claude Code, Codex, OpenCode,
//! Pi and OMP. Cursor, Antigravity, Grok Build and ACP agents cannot fork one.
//!
//! Where the harness can write the summary in the background itself, the switch
//! turns that on and Koko prepares no copy ([`Skip::Native`]): Codex with
//! `features.async_compaction` and OpenCode 2.3.1+ with `compaction.background`.
//! Claude Code's own background summary is turned off while Koko prepares one; a
//! person who turned it off themselves (`precomputeCompactionEnabled: false`) gets
//! no copy either ([`Skip::OptedOut`]). After a switch the next copy is measured
//! from the context the summary kept ([`Adopted`]), so a large summary does not set
//! off another copy straight away.
//!
//! The decisions are pure functions ([`start`], [`check_copy`], [`decide_switch`]),
//! tested without a harness.

use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Result, anyhow};
use koko_drivers::{BackgroundCompaction, DriverEvent, RewindPoint, SessionConfig, SpawnedSession, TurnAnchors};
use koko_protocol::*;
use serde::{Deserialize, Serialize};

use super::{Orchestrator, is_compact_message, session_clear};

/// No new copy on the same session until its context grew by this share of the limit.
pub(super) const REARM_PERCENT: u64 = 10;
/// A copy must come back at most this share of its source's size.
pub(super) const MAX_AFTER_PERCENT: u64 = 60;
/// Most exchanges after the cut carried into the copy as text.
pub(super) const MAX_TAIL_TURNS: usize = 6;
/// Largest text those exchanges may take.
pub(super) const MAX_TAIL_BYTES: usize = 24 * 1024;
/// Copies prepared at once across the daemon.
pub(super) const MAX_PREPARING: usize = 2;
/// How long a copy's harness may take to say it compacted after its call ended.
const COMPACTED_NOTICE_GRACE: Duration = Duration::from_secs(5);
/// How long a copy has to compact.
pub(super) const PREPARE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// What the provider copy of the first message after a switch starts with.
const TAIL_HEADER: &str = "[Koko] This session continues from a compacted copy prepared in the background. \
These exchanges happened after the copy was made, so your summary does not include them:";

fn anchor_key(thread_id: ThreadId) -> String {
    format!("bg_compaction_anchor:{thread_id}")
}

fn copy_key(thread_id: ThreadId) -> String {
    format!("bg_compaction_copy:{thread_id}")
}

fn tail_key(thread_id: ThreadId) -> String {
    format!("bg_compaction_tail:{thread_id}")
}

fn adopted_key(thread_id: ThreadId) -> String {
    format!("bg_compaction_adopted:{thread_id}")
}

fn attempt_key(thread_id: ThreadId) -> String {
    format!("bg_compaction_attempt:{thread_id}")
}

/// The last finished turn of a session: where a copy is cut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Anchor {
    pub session_id: String,
    pub turn_id: TurnId,
    pub cut: Cut,
    /// The session finished a turn before this one. A cut before the session's first
    /// turn would leave nothing to compact.
    #[serde(default)]
    pub follows_turn: bool,
}

/// Where the fork is cut, in the harness's own ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum Cut {
    /// Keep everything through the turn's last entry (Claude: the last assistant uuid).
    Through { end: String },
    /// Keep everything before the turn (Codex turn id, OpenCode user message id, Pi and
    /// OMP user entry id); the turn itself rides along as text.
    Before { turn: String },
}

impl Cut {
    /// Whether the copy leaves out the anchor's own turn.
    pub(super) fn leaves_out_turn(&self) -> bool {
        matches!(self, Cut::Before { .. })
    }
}

/// Whether the harness reports a compacted session's size as soon as it compacts.
/// The others report it with their next reply, and what they report at the end of
/// the compaction itself is the size of the call that summarized the session.
pub(super) fn reports_size_after_compaction(kind: ProviderKind) -> bool {
    kind == ProviderKind::ClaudeCode
}

/// A harness's notice that it compacted (OpenCode writes it in lower case).
pub(super) fn is_compacted_notice(text: &str) -> bool {
    let marker = koko_drivers::mcp_apps::CONTEXT_COMPACTED;
    text.get(..marker.len()).is_some_and(|start| start.eq_ignore_ascii_case(marker))
}

/// A compacted copy waiting for the next message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Copy {
    pub provider: ProviderInstance,
    pub source_session_id: String,
    pub session_id: String,
    /// The last finished turn when the copy was cut.
    pub anchor_turn: TurnId,
    /// The copy was cut before `anchor_turn`, which rides along as text.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub anchor_in_tail: bool,
    pub context_tokens_before: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens_after: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

/// The last copy started on a session, so a discarded one is not prepared again at once.
/// The copy a thread switched to, and the context its summary left: the next copy
/// is measured from there, so a large summary does not set off another one at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Adopted {
    pub session_id: String,
    /// The first context measured on the copy; unknown until its first report.
    pub retained_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Attempt {
    pub session_id: String,
    pub context_tokens: u64,
}

/// What [`start`] needs to know about a thread.
#[derive(Debug, Clone)]
pub(super) struct StartFacts {
    pub enabled: bool,
    pub kind: ProviderKind,
    /// A provider subagent's, inbound proxy's, moved or Coordinator thread.
    pub excluded: bool,
    pub session: Option<String>,
    pub anchor: Option<Anchor>,
    pub context: Option<ContextUsage>,
    pub auto_compact_tokens: Option<u64>,
    pub start_percent: u8,
    /// A copy is being prepared, or one is ready.
    pub copy_pending: bool,
    pub last_attempt: Option<Attempt>,
    /// How the live harness process compacts in the background, if one is running.
    pub harness: Option<BackgroundCompaction>,
    pub adopted: Option<Adopted>,
}

/// A copy to prepare.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct StartPlan {
    pub kind: ProviderKind,
    pub source_session_id: String,
    pub anchor: Anchor,
    pub context_tokens: u64,
}

/// Why no copy is prepared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Skip {
    Off,
    Unsupported,
    Excluded,
    NoSession,
    /// No finished turn of this session to cut at.
    NoAnchor,
    /// Below the start, or the size or limit is unknown.
    Small,
    Pending,
    /// A copy of this session was tried at about this size.
    Retried,
    /// The harness writes the summary in the background itself (Codex, OpenCode 2.3.1+).
    Native,
    /// The person turned the harness's own background summaries off (Claude Code).
    OptedOut,
}

/// The limit a thread's context is measured against: the harness compacts there.
pub(super) fn limit(context: &ContextUsage, auto_compact_tokens: Option<u64>) -> u64 {
    match auto_compact_tokens {
        Some(threshold) if context.window_tokens > 0 => threshold.min(context.window_tokens),
        Some(threshold) => threshold,
        None => context.window_tokens,
    }
}

/// Whether to prepare a copy now.
pub(super) fn start(facts: &StartFacts) -> Result<StartPlan, Skip> {
    if !facts.enabled {
        return Err(Skip::Off);
    }
    if !BACKGROUND_COMPACTION_HARNESSES.contains(&facts.kind) {
        return Err(Skip::Unsupported);
    }
    if facts.excluded {
        return Err(Skip::Excluded);
    }
    // Codex always writes its own summary when the switch is on; the others say so once running.
    let harness =
        facts.harness.unwrap_or(if facts.kind == ProviderKind::Codex { BackgroundCompaction::Native } else { BackgroundCompaction::Koko });
    match harness {
        BackgroundCompaction::Koko => {}
        BackgroundCompaction::Native => return Err(Skip::Native),
        BackgroundCompaction::OptedOut => return Err(Skip::OptedOut),
    }
    let session = facts.session.clone().ok_or(Skip::NoSession)?;
    let anchor = facts
        .anchor
        .clone()
        .filter(|anchor| anchor.session_id == session && (anchor.follows_turn || !anchor.cut.leaves_out_turn()))
        .ok_or(Skip::NoAnchor)?;
    let context = facts.context.as_ref().ok_or(Skip::Small)?;
    let limit = limit(context, facts.auto_compact_tokens);
    let retained = facts
        .adopted
        .as_ref()
        .filter(|adopted| adopted.session_id == session)
        .and_then(|adopted| adopted.retained_tokens)
        .filter(|retained| *retained < limit)
        .unwrap_or(0);
    if limit == 0 || context.used_tokens.saturating_sub(retained) * 100 < (limit - retained) * u64::from(facts.start_percent) {
        return Err(Skip::Small);
    }
    if facts.copy_pending {
        return Err(Skip::Pending);
    }
    if let Some(attempt) = &facts.last_attempt
        && attempt.session_id == session
        && context.used_tokens < attempt.context_tokens + limit * REARM_PERCENT / 100
    {
        return Err(Skip::Retried);
    }
    Ok(StartPlan { kind: facts.kind, source_session_id: session, anchor, context_tokens: context.used_tokens })
}

/// What the copy's harness reported while it compacted.
#[derive(Debug, Clone, Default)]
pub(super) struct Outcome {
    pub session_id: Option<String>,
    pub compacted: bool,
    pub pre_tokens: Option<u64>,
    pub post_tokens: Option<u64>,
    /// The copy's context once it finished, from its usage report.
    pub context_after: Option<u64>,
    pub stop_reason: Option<StopReason>,
    pub usage: Option<Usage>,
    pub cost_usd: Option<f64>,
}

/// Whether the copy is fit to switch to. Returns its id and size before and after
/// (after only where the harness reports it at once).
pub(super) fn check_copy(outcome: &Outcome, plan: &StartPlan) -> Result<(String, u64, Option<u64>), BackgroundCompactionDiscard> {
    use BackgroundCompactionDiscard::ValidationFailed;
    if outcome.stop_reason != Some(StopReason::Completed) || !outcome.compacted {
        return Err(ValidationFailed);
    }
    let session_id = outcome.session_id.clone().filter(|id| !id.is_empty() && *id != plan.source_session_id).ok_or(ValidationFailed)?;
    let before = outcome.pre_tokens.unwrap_or(plan.context_tokens);
    if before == 0 {
        return Err(ValidationFailed);
    }
    let reported = outcome.post_tokens.or(outcome.context_after.filter(|_| reports_size_after_compaction(plan.kind)));
    match reported {
        Some(after) if after * 100 > before * MAX_AFTER_PERCENT => Err(ValidationFailed),
        Some(after) => Ok((session_id, before, Some(after))),
        None if reports_size_after_compaction(plan.kind) => Err(ValidationFailed),
        None => Ok((session_id, before, None)),
    }
}

/// What [`decide_switch`] needs besides the log.
#[derive(Debug, Clone)]
pub(super) struct SwitchFacts {
    pub enabled: bool,
    pub provider: ProviderInstance,
    pub session: Option<String>,
    /// The message about to be sent is `/compact`.
    pub compact_message: bool,
}

/// The exchanges after the cut, for the copy.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Tail {
    pub turns: u32,
    pub text: Option<String>,
}

/// Whether the thread may move to `copy` for the turn `current`, and what it must carry along.
pub(super) fn decide_switch(
    copy: &Copy,
    facts: &SwitchFacts,
    events: &[ThreadEvent],
    entries: &[TranscriptEntry],
    current: TurnId,
) -> Result<Tail, BackgroundCompactionDiscard> {
    use BackgroundCompactionDiscard as Discard;
    if !facts.enabled {
        return Err(Discard::SettingOff);
    }
    if facts.compact_message {
        return Err(Discard::Superseded);
    }
    if facts.provider != copy.provider || facts.session.as_deref() != Some(copy.source_session_id.as_str()) {
        return Err(Discard::SessionChanged);
    }
    let anchor_started = events
        .iter()
        .position(|event| event.turn_id == Some(copy.anchor_turn) && matches!(event.payload, EventPayload::TurnStarted { .. }))
        .ok_or(Discard::Reverted)?;
    let mut tail_turns: Vec<TurnId> = Vec::new();
    // A copy cut before the anchor's turn carries that turn as text.
    if copy.anchor_in_tail {
        let EventPayload::TurnStarted { message, .. } = &events[anchor_started].payload else { return Err(Discard::Reverted) };
        if is_compact_message(message) {
            return Err(Discard::Stale);
        }
        if has_attachment(message) {
            return Err(Discard::Attachment);
        }
        tail_turns.push(copy.anchor_turn);
    }
    for event in &events[anchor_started + 1..] {
        if event.turn_id == Some(copy.anchor_turn) || event.turn_id == Some(current) {
            continue;
        }
        match &event.payload {
            EventPayload::WorkspaceReverted { .. } => return Err(Discard::Reverted),
            EventPayload::SessionCleared { .. } => return Err(Discard::Cleared),
            EventPayload::AccountSwitched { .. }
            | EventPayload::SessionTransitioned { .. }
            | EventPayload::ContextRotationStarted { .. }
            | EventPayload::ContextRotated { .. }
            | EventPayload::BackgroundCompactionSwitched { .. } => return Err(Discard::SessionChanged),
            EventPayload::ProviderNotice { text, .. } if is_compacted_notice(text) => {
                return Err(Discard::Stale);
            }
            EventPayload::IdleCompactionStarted { .. } => return Err(Discard::Stale),
            EventPayload::TurnStarted { message, .. } => {
                if is_compact_message(message) {
                    return Err(Discard::Stale);
                }
                if has_attachment(message) {
                    return Err(Discard::Attachment);
                }
                if let Some(turn_id) = event.turn_id {
                    tail_turns.push(turn_id);
                }
            }
            _ => {}
        }
    }
    if tail_turns.len() > MAX_TAIL_TURNS {
        return Err(Discard::TailTooLarge);
    }
    let text = tail_text(entries, &tail_turns);
    if text.as_ref().is_some_and(|text| text.len() > MAX_TAIL_BYTES) {
        return Err(Discard::TailTooLarge);
    }
    Ok(Tail { turns: tail_turns.len() as u32, text })
}

/// An image, media or file can't ride along as text.
fn has_attachment(message: &UserMessage) -> bool {
    message.parts.iter().any(|part| matches!(part, ContentPart::Image { .. } | ContentPart::Media { .. } | ContentPart::Attachment { .. }))
}

/// The exchanges of `turns`, the user's words and the final reply of each, oldest first.
fn tail_text(entries: &[TranscriptEntry], turns: &[TurnId]) -> Option<String> {
    if turns.is_empty() {
        return None;
    }
    let mut out = String::from(TAIL_HEADER);
    for turn in turns {
        let users: Vec<String> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::User { turn_id, message, .. } if turn_id == turn => Some(message.plain_text()),
                _ => None,
            })
            .collect();
        let terminal = entries.iter().find_map(|entry| match entry {
            TranscriptEntry::TurnSummary { turn_id, terminal_message_id, .. } if turn_id == turn => *terminal_message_id,
            _ => None,
        });
        // One message id may span several segments: join them, then prefer the turn's terminal message.
        let mut replies: Vec<(MessageId, String)> = Vec::new();
        for entry in entries {
            if let TranscriptEntry::Assistant { id, turn_id, origin: EventOrigin::Root, text, .. } = entry
                && turn_id == turn
                && !text.trim().is_empty()
            {
                match replies.iter_mut().find(|(reply, _)| reply == id) {
                    Some((_, existing)) => existing.push_str(text),
                    None => replies.push((*id, text.clone())),
                }
            }
        }
        let reply = terminal.and_then(|terminal| replies.iter().find(|(id, _)| *id == terminal)).or(replies.last());
        for user in users {
            out.push_str(&format!("\n\n[User]\n{}", user.trim()));
        }
        match reply {
            Some((_, text)) => out.push_str(&format!("\n\n[Assistant]\n{}", text.trim())),
            None => out.push_str("\n\n[Assistant]\n(no reply text)"),
        }
    }
    Some(out)
}

/// Stops a copy being prepared, carrying why.
type Stop = tokio::sync::watch::Sender<Option<BackgroundCompactionDiscard>>;
/// The copies being prepared: how to stop each, and its task.
type Preparing = HashMap<ThreadId, (Stop, tokio::task::JoinHandle<()>)>;
/// How preparing a copy ended, and what its harness reported either way.
type Prepared = (std::result::Result<(), BackgroundCompactionDiscard>, Outcome);

/// Copies being prepared, each with the way to stop it.
#[derive(Default)]
pub(super) struct BackgroundCompactions {
    preparing: std::sync::Mutex<Preparing>,
    /// Threads claimed by [`Self::claim`] whose task is not registered yet.
    claimed: std::sync::Mutex<std::collections::HashSet<ThreadId>>,
}

impl BackgroundCompactions {
    fn lock(&self) -> std::sync::MutexGuard<'_, Preparing> {
        self.preparing.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn claims(&self) -> std::sync::MutexGuard<'_, std::collections::HashSet<ThreadId>> {
        self.claimed.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether a copy of this thread is being prepared.
    pub(super) fn preparing(&self, thread_id: ThreadId) -> bool {
        self.claims().contains(&thread_id)
    }

    /// Take the thread's slot, if it and a daemon-wide one are free.
    fn claim(&self, thread_id: ThreadId) -> bool {
        let mut claims = self.claims();
        if claims.contains(&thread_id) || claims.len() >= MAX_PREPARING {
            return false;
        }
        claims.insert(thread_id)
    }

    fn release(&self, thread_id: ThreadId) {
        self.claims().remove(&thread_id);
        self.lock().remove(&thread_id);
    }

    /// Stop the thread's copy, if one is being prepared: it is discarded for `reason`.
    pub(super) fn cancel(&self, thread_id: ThreadId, reason: BackgroundCompactionDiscard) {
        if let Some((stop, _)) = self.lock().get(&thread_id) {
            let _ = stop.send(Some(reason));
        }
    }

    /// Stop every copy being prepared and wait (briefly) until each has recorded its end.
    async fn stop_all(&self) {
        let handles: Vec<_> = self
            .lock()
            .drain()
            .map(|(_, (stop, handle))| {
                let _ = stop.send(Some(BackgroundCompactionDiscard::Shutdown));
                handle
            })
            .collect();
        let _ = tokio::time::timeout(Duration::from_secs(10), futures::future::join_all(handles)).await;
    }
}

impl Orchestrator {
    /// After a turn finished: remember where its session can be cut.
    pub(super) fn record_background_anchor(&self, thread: &Thread, turn_id: TurnId, anchors: &TurnAnchors) -> Result<()> {
        if !self.inner.settings.get().compaction.background_for(thread.provider.kind) {
            return Ok(());
        }
        let Some(session_id) = thread.provider_session_id.clone() else { return Ok(()) };
        // Cut after the turn where the harness can, else before it.
        let cut = match (anchors.previous_end.clone(), anchors.turn_id.clone()) {
            (Some(end), _) => Cut::Through { end },
            (None, Some(turn)) => Cut::Before { turn },
            (None, None) => return Ok(()),
        };
        let follows_turn = self
            .inner
            .store
            .meta_get(&anchor_key(thread.id))?
            .and_then(|saved| serde_json::from_str::<Anchor>(&saved).ok())
            .is_some_and(|earlier| earlier.session_id == session_id);
        let anchor = Anchor { session_id, turn_id, cut, follows_turn };
        self.inner.store.meta_set(&anchor_key(thread.id), &serde_json::to_string(&anchor)?)
    }

    /// The copy waiting for this thread's next message, if any.
    pub(super) fn background_copy(&self, thread_id: ThreadId) -> Result<Option<Copy>> {
        let Some(saved) = self.inner.store.meta_get(&copy_key(thread_id))?.filter(|saved| !saved.is_empty()) else { return Ok(None) };
        Ok(serde_json::from_str(&saved).ok())
    }

    /// Everything [`start`] reads.
    pub(super) fn background_start_facts(
        &self,
        thread_id: ThreadId,
        context: Option<ContextUsage>,
        harness: Option<BackgroundCompaction>,
    ) -> Result<StartFacts> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let settings = self.inner.settings.get();
        let enabled = settings.compaction.background_for(thread.provider.kind);
        let read = |key: String| -> Result<Option<String>> { Ok(self.inner.store.meta_get(&key)?.filter(|saved| !saved.is_empty())) };
        let reported = context.clone();
        let context = match context {
            Some(context) => Some(context),
            None if enabled => self.inner.store.provider_usage_through(thread_id, EventSeq::MAX)?.context,
            None => None,
        };
        let session = thread.provider_session_id.clone();
        let mut adopted: Option<Adopted> = read(adopted_key(thread_id))?.and_then(|saved| serde_json::from_str(&saved).ok());
        if let (Some(entry), Some(context)) = (adopted.as_mut(), &reported)
            && entry.retained_tokens.is_none()
            && session.as_ref() == Some(&entry.session_id)
        {
            entry.retained_tokens = Some(context.used_tokens);
            self.inner.store.meta_set(&adopted_key(thread_id), &serde_json::to_string(&entry)?)?;
        }
        Ok(StartFacts {
            enabled,
            kind: thread.provider.kind,
            excluded: thread.subagent.is_some()
                || thread.coordinator_project_id.is_some()
                || thread.inbound.is_some()
                || thread.moved.is_some(),
            session,
            anchor: read(anchor_key(thread_id))?.and_then(|saved| serde_json::from_str(&saved).ok()),
            context,
            auto_compact_tokens: settings.compaction.auto_compact_tokens.get(&thread.provider.kind).copied(),
            start_percent: settings.compaction.background_start_percent(),
            copy_pending: self.inner.background_compactions.preparing(thread_id) || self.background_copy(thread_id)?.is_some(),
            last_attempt: read(attempt_key(thread_id))?.and_then(|saved| serde_json::from_str(&saved).ok()),
            harness,
            adopted,
        })
    }

    /// A turn reported its context size, or finished: start a copy if it is time. Never blocks the caller.
    pub(super) fn consider_background_compaction(&self, thread_id: ThreadId, context: Option<ContextUsage>) {
        if self.inner.settings.get().compaction.background.is_empty() || self.shutting_down() {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let harness = this.inner.sessions.lock().await.get(&thread_id).map(|live| live.session.background_compaction());
            let plan = match this.background_start_facts(thread_id, context, harness) {
                Ok(facts) => start(&facts),
                Err(error) => {
                    tracing::debug!(%thread_id, %error, "could not check for a background compaction");
                    return;
                }
            };
            match plan {
                Ok(plan) => this.start_background_copy(thread_id, plan),
                Err(skip) => tracing::trace!(%thread_id, ?skip, "no background compaction"),
            }
        });
    }

    /// Prepare the copy in its own task, unless one is under way here or the daemon is at its limit.
    pub(super) fn start_background_copy(&self, thread_id: ThreadId, plan: StartPlan) {
        let compactions = &self.inner.background_compactions;
        if !compactions.claim(thread_id) {
            return;
        }
        let attempt = Attempt { session_id: plan.source_session_id.clone(), context_tokens: plan.context_tokens };
        if let Err(error) = serde_json::to_string(&attempt)
            .map_err(anyhow::Error::from)
            .and_then(|saved| self.inner.store.meta_set(&attempt_key(thread_id), &saved))
        {
            tracing::warn!(%thread_id, %error, "could not record the background compaction attempt");
            compactions.release(thread_id);
            return;
        }
        tracing::info!(%thread_id, context_tokens = plan.context_tokens, "preparing a compacted copy in the background");
        let (stop, stopped) = tokio::sync::watch::channel(None);
        let this = self.clone();
        // Hold the task until it is registered, so a release always finds it.
        let (registered, ready) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            if ready.await.is_err() {
                return;
            }
            let result = this.prepare_background_copy(thread_id, &plan, stopped).await;
            if let Err(error) = this.finish_background_copy(thread_id, &plan, result) {
                tracing::warn!(%thread_id, %error, "could not record the background compaction");
            }
            this.inner.background_compactions.release(thread_id);
        });
        compactions.lock().insert(thread_id, (stop, handle));
        let _ = registered.send(());
    }

    /// Fork the source at its anchor, compact the fork, and report what it did.
    async fn prepare_background_copy(
        &self,
        thread_id: ThreadId,
        plan: &StartPlan,
        mut stopped: tokio::sync::watch::Receiver<Option<BackgroundCompactionDiscard>>,
    ) -> Prepared {
        let failed = |outcome: Outcome| (Err(BackgroundCompactionDiscard::Failed), outcome);
        let thread = match self.inner.store.thread_get(thread_id) {
            Ok(Some(thread)) => thread,
            _ => return failed(Outcome::default()),
        };
        let SpawnedSession { session, mut events } = match self.spawn_background_copy(&thread, plan).await {
            Ok(spawned) => spawned,
            Err(error) => {
                tracing::info!(%thread_id, %error, "the background copy did not start");
                return failed(Outcome::default());
            }
        };
        let mut outcome = Outcome::default();
        let result = async {
            if let Err(error) = session.compact().await {
                tracing::info!(%thread_id, %error, "the background copy did not take the compaction");
                return Err(BackgroundCompactionDiscard::Failed);
            }
            let deadline = tokio::time::sleep(PREPARE_TIMEOUT);
            tokio::pin!(deadline);
            loop {
                let event = tokio::select! {
                    event = events.recv() => event,
                    _ = &mut deadline => return Err(BackgroundCompactionDiscard::Failed),
                    changed = stopped.changed() => {
                        let reason = if changed.is_ok() { *stopped.borrow() } else { None };
                        return Err(reason.unwrap_or(BackgroundCompactionDiscard::Shutdown));
                    }
                };
                match event {
                    None | Some(DriverEvent::Exited { .. }) | Some(DriverEvent::TurnFailed { .. }) => {
                        return Err(BackgroundCompactionDiscard::Failed);
                    }
                    Some(DriverEvent::SessionBound { session_id, .. }) => outcome.session_id = Some(session_id),
                    Some(DriverEvent::Notice { text, data, .. }) if is_compacted_notice(&text) => {
                        outcome.compacted = true;
                        let tokens = |key: &str| data.as_ref().and_then(|data| data.get(key)).and_then(serde_json::Value::as_u64);
                        outcome.pre_tokens = tokens("pre_tokens");
                        outcome.post_tokens = tokens("post_tokens");
                    }
                    Some(DriverEvent::UsageUpdated(usage)) => {
                        if let Some(context) = usage.context {
                            outcome.context_after = Some(context.used_tokens);
                        }
                    }
                    Some(DriverEvent::TurnCompleted { stop_reason, usage, cost_usd, .. }) => {
                        outcome.stop_reason = Some(stop_reason);
                        outcome.usage = Some(usage);
                        outcome.cost_usd = cost_usd;
                        if !outcome.compacted {
                            // OpenCode can end the call before its compaction notice arrives.
                            let late = tokio::time::timeout(COMPACTED_NOTICE_GRACE, async {
                                while let Some(event) = events.recv().await {
                                    if let DriverEvent::Notice { text, .. } = event
                                        && is_compacted_notice(&text)
                                    {
                                        return true;
                                    }
                                }
                                false
                            });
                            outcome.compacted = late.await.unwrap_or(false);
                        }
                        return Ok(());
                    }
                    // A compaction calls no tools and asks nothing: anything else is work nobody would see.
                    Some(
                        DriverEvent::PermissionRequest { .. }
                        | DriverEvent::AsyncQuestions(_)
                        | DriverEvent::AppToolRequest { .. }
                        | DriverEvent::ToolStarted(_)
                        | DriverEvent::RuntimeTaskStarted(_),
                    ) => return Err(BackgroundCompactionDiscard::Failed),
                    Some(_) => {}
                }
            }
        }
        .await;
        if let Err(error) = session.close().await {
            tracing::debug!(%thread_id, %error, "the background copy did not close cleanly");
        }
        (result, outcome)
    }

    /// The copy's harness process: the thread's account, model and folder, no Koko tools, asking before anything.
    async fn spawn_background_copy(&self, thread: &Thread, plan: &StartPlan) -> Result<SpawnedSession> {
        let driver = self
            .inner
            .drivers
            .get(thread.provider.kind)
            .ok_or_else(|| anyhow!("provider {} is not available in this build", thread.provider.kind))?;
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("Project not found"))?;
        let mut provider_settings =
            crate::settings::provider_settings(&self.inner.settings.get(), thread.provider.kind, Some(&project.path));
        provider_settings.env = self.account_environment(thread)?;
        let borrowed = self.borrowed_login(thread, &mut provider_settings.env).await?;
        let config = SessionConfig {
            cwd: std::path::PathBuf::from(&thread.cwd),
            model: thread.model.clone(),
            effort: thread.effort.clone(),
            permission_mode: PermissionMode::Supervised,
            native_tool_bridge: None,
            resume_session_id: Some(plan.source_session_id.clone()),
            resume_lacks_instructions: false,
            fork: true,
            rewind: Some(match &plan.anchor.cut {
                Cut::Through { end } => RewindPoint {
                    drop_from: TurnAnchors::default(),
                    keep_through: Some(TurnAnchors { turn_id: None, previous_end: Some(end.clone()) }),
                },
                Cut::Before { turn } => {
                    RewindPoint { drop_from: TurnAnchors { turn_id: Some(turn.clone()), previous_end: None }, keep_through: None }
                }
            }),
            binary: provider_settings.binary.map(std::path::PathBuf::from),
            env: provider_settings.env.into_iter().collect(),
            compaction: self.compaction_launch(&thread.provider),
            additional_dirs: Vec::new(),
        };
        let spawned = driver.spawn(config).await;
        if let Some(handle) = &borrowed {
            koko_drivers::login_lend::unregister(handle);
        }
        Ok(spawned?)
    }

    /// Keep a copy that checks out, or record why it was thrown away. Either way its cost is counted.
    fn finish_background_copy(&self, thread_id: ThreadId, plan: &StartPlan, (result, outcome): Prepared) -> Result<()> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        // The fork is this thread's, used or not: pickers must not offer it as another conversation.
        if let Some(id) = &outcome.session_id {
            session_clear::remember_left_session(&self.inner.store, thread_id, &thread.provider, id)?;
        }
        if let Some(usage) = &outcome.usage {
            self.inner.store.usage_insert(&koko_store::TurnUsageRow {
                turn_id: uuid::Uuid::now_v7(),
                thread_id,
                provider: thread.provider.kind,
                model: thread.model.clone(),
                usage: usage.clone(),
                cost_usd: outcome.cost_usd,
                duration_ms: 0,
                at: chrono::Utc::now(),
                partial: false,
            })?;
        }
        let checked = result.and_then(|()| check_copy(&outcome, plan));
        // The thread may have left the session while the copy compacted.
        let checked = checked.and_then(|copy| {
            if thread.provider_session_id.as_deref() == Some(plan.source_session_id.as_str()) {
                Ok(copy)
            } else {
                Err(BackgroundCompactionDiscard::SessionChanged)
            }
        });
        match checked {
            Ok((session_id, before, after)) => {
                let copy = Copy {
                    provider: thread.provider.clone(),
                    source_session_id: plan.source_session_id.clone(),
                    session_id,
                    anchor_turn: plan.anchor.turn_id,
                    anchor_in_tail: plan.anchor.cut.leaves_out_turn(),
                    context_tokens_before: before,
                    context_tokens_after: after,
                    cost_usd: outcome.cost_usd,
                };
                tracing::info!(%thread_id, before, ?after, "a compacted copy is ready for the next message");
                self.inner.store.meta_set(&copy_key(thread_id), &serde_json::to_string(&copy)?)
            }
            Err(reason) => {
                tracing::info!(%thread_id, ?reason, "discarded the background compaction");
                self.emit(
                    thread_id,
                    None,
                    EventPayload::BackgroundCompactionDiscarded {
                        reason,
                        context_tokens_before: plan.context_tokens,
                        cost_usd: outcome.cost_usd,
                    },
                )?;
                Ok(())
            }
        }
    }

    /// The thread's conversation was cut or replaced (a rewind, `/clear`): stop and discard its copy, and forget
    /// the cut point, which may belong to a turn that is gone.
    pub(super) fn reset_background_compaction(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
        reason: BackgroundCompactionDiscard,
    ) -> Result<()> {
        self.inner.background_compactions.cancel(thread_id, reason);
        self.inner.store.meta_set(&anchor_key(thread_id), "")?;
        self.discard_background_copy(thread_id, turn_id, reason)
    }

    /// Throw a ready copy away; the thread keeps its own session.
    pub(super) fn discard_background_copy(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
        reason: BackgroundCompactionDiscard,
    ) -> Result<()> {
        let Some(copy) = self.background_copy(thread_id)? else { return Ok(()) };
        self.inner.store.meta_set(&copy_key(thread_id), "")?;
        tracing::info!(%thread_id, ?reason, "discarded the compacted copy");
        self.emit(
            thread_id,
            turn_id,
            EventPayload::BackgroundCompactionDiscarded {
                reason,
                context_tokens_before: copy.context_tokens_before,
                cost_usd: copy.cost_usd,
            },
        )?;
        Ok(())
    }

    /// Before a turn's message is sent: move the thread onto its ready copy if that is still safe, and return
    /// the thread as it now is. The text that must ride in front of the message waits in [`Self::background_tail`],
    /// so a resent turn carries it too. Any failure keeps the thread on its own session.
    pub(super) async fn switch_to_background_copy(&self, thread: Thread, turn_id: TurnId, message: &UserMessage) -> Thread {
        match self.try_switch_to_background_copy(&thread, turn_id, message).await {
            Ok(Some(switched)) => switched,
            Ok(None) => thread,
            Err(error) => {
                tracing::warn!(thread_id = %thread.id, %error, "could not switch to the compacted copy");
                if let Err(error) = self.discard_background_copy(thread.id, Some(turn_id), BackgroundCompactionDiscard::Failed) {
                    tracing::warn!(thread_id = %thread.id, %error, "could not discard the compacted copy");
                }
                thread
            }
        }
    }

    /// The exchanges since the copy was cut, for the provider copy of `turn_id`'s message (the turn that switched).
    pub(super) fn background_tail(&self, thread_id: ThreadId, turn_id: TurnId) -> Option<String> {
        let saved = self.inner.store.meta_get(&tail_key(thread_id)).ok().flatten().filter(|saved| !saved.is_empty())?;
        let (turn, text): (TurnId, String) = serde_json::from_str(&saved).ok()?;
        (turn == turn_id).then_some(text)
    }

    async fn try_switch_to_background_copy(&self, thread: &Thread, turn_id: TurnId, message: &UserMessage) -> Result<Option<Thread>> {
        let Some(copy) = self.background_copy(thread.id)? else { return Ok(None) };
        let current = self.inner.store.thread_get(thread.id)?.unwrap_or_else(|| thread.clone());
        let facts = SwitchFacts {
            enabled: self.inner.settings.get().compaction.background_for(current.provider.kind),
            provider: current.provider.clone(),
            session: current.provider_session_id.clone(),
            compact_message: is_compact_message(message),
        };
        let events = self.inner.store.events_for_thread(thread.id)?;
        let entries = koko_store::project_transcript(&events);
        let tail = match decide_switch(&copy, &facts, &events, &entries, turn_id) {
            Ok(tail) => tail,
            Err(reason) => {
                self.discard_background_copy(thread.id, Some(turn_id), reason)?;
                return Ok(None);
            }
        };
        // The source's process goes: the next session resumes the copy. The source itself stays for rewinds.
        // The closes run under a release barrier instead of inline: a source
        // process that never finishes closing must not hang this switch
        // (and every later send) before delivery. `ensure_session` waits
        // on the barrier, bounded by `RELEASE_WAIT`, before spawning the
        // copy's session.
        let closing = {
            let mut sessions = self.inner.sessions.lock().await;
            let live = sessions.remove(&thread.id);
            let mut retained_sessions = self.inner.retained_sessions.lock().await;
            let keys: Vec<_> = retained_sessions.keys().filter(|(id, _)| *id == thread.id).cloned().collect();
            let retained: Vec<_> = keys.into_iter().filter_map(|key| retained_sessions.remove(&key)).map(|(_, live)| live).collect();
            let lives: Vec<_> = live.into_iter().chain(retained).collect();
            if lives.is_empty() {
                None
            } else {
                let barrier = self.begin_release(thread.id);
                for live in &lives {
                    live.mark_released();
                    self.revoke_native_session(live);
                }
                Some((lives, barrier))
            }
        };
        if let Some((lives, barrier)) = closing {
            self.spawn_released_close(thread.id, lives, barrier, "the source session did not close cleanly", None);
        }
        let mut switched = self.inner.store.thread_get(thread.id)?.unwrap_or(current);
        self.leave_current_session(&switched)?;
        switched.provider_session_id = Some(copy.session_id.clone());
        let switched = self.update_thread(switched)?;
        self.save_account_binding(&switched)?;
        self.inner.store.meta_set(&copy_key(thread.id), "")?;
        let tail_saved = match &tail.text {
            Some(text) => serde_json::to_string(&(turn_id, text))?,
            None => String::new(),
        };
        self.inner.store.meta_set(&tail_key(thread.id), &tail_saved)?;
        let adopted = Adopted { session_id: copy.session_id.clone(), retained_tokens: None };
        self.inner.store.meta_set(&adopted_key(thread.id), &serde_json::to_string(&adopted)?)?;
        tracing::info!(thread_id = %thread.id, tail_turns = tail.turns, "switched to the compacted copy");
        self.emit(
            thread.id,
            Some(turn_id),
            EventPayload::BackgroundCompactionSwitched {
                provider: copy.provider.clone(),
                previous_session_id: copy.source_session_id.clone(),
                session_id: copy.session_id.clone(),
                context_tokens_before: copy.context_tokens_before,
                context_tokens_after: copy.context_tokens_after,
                tail_turns: tail.turns,
                cost_usd: copy.cost_usd,
            },
        )?;
        Ok(Some(switched))
    }

    /// The daemon is stopping: stop copies being prepared and discard ready ones.
    pub(super) async fn shutdown_background_compactions(&self) {
        self.inner.background_compactions.stop_all().await;
        if let Err(error) = self.discard_leftover_background_copies() {
            tracing::warn!(%error, "could not discard the compacted copies");
        }
    }

    /// Discard every ready copy, as at shutdown. Also run at startup, for a daemon that stopped without it.
    pub fn discard_leftover_background_copies(&self) -> Result<()> {
        for (key, saved) in self.inner.store.meta_list_prefix("bg_compaction_copy:")? {
            if saved.is_empty() {
                continue;
            }
            let Some(thread_id) = key.strip_prefix("bg_compaction_copy:").and_then(|id| id.parse::<ThreadId>().ok()) else { continue };
            if self.inner.store.thread_get(thread_id)?.is_none() {
                self.inner.store.meta_set(&key, "")?;
                continue;
            }
            self.discard_background_copy(thread_id, None, BackgroundCompactionDiscard::Shutdown)?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "background_compaction_tests.rs"]
mod tests;
