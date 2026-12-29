// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals learning (#248): a Pal drafted from a description, the nightly learning review
//! and the weekly memory tidy. Ported from the upstream `botCreationDraft.ts`,
//! `botProjectMemoryReview.ts`, `globalMemoryTidy.ts` and `memoryTidyTurnCore.ts`.
//!
//! - The draft is one model call down the same helper chain as thread titles and recaps
//!   (`one_shot_chain`), with the upstream 90 s budget; an answer that is not a valid draft moves
//!   on to the next helper.
//! - A review or tidy is a turn of the Pal itself in its hidden review conversation
//!   ([`LinkRole::Review`]), so it has its persona, its memory tool and its folder, and
//!   reuses the group chat runner to wait for the reply.
//! - One daemon task checks the clock ([`Orchestrator::pal_learning_run`]): it samples its
//!   own wake gate like the schedules loop (`schedules/wake.rs`), so nothing starts in a
//!   brief background wake, and the decisions take the time as an argument.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::methods::{HelperTextFeature, ThreadsCreateParams};
use koko_protocol::{
    EventPayload, MemoryScope, PalDraft, PalGroupAuthor, PalGroupNotice, PalId, PalLearningJob, PalLearningOutcome, PalLearningState,
    PalStatus, PalsDraftsCreateParams, PalsLearningSetParams, PermissionMode, ProviderInstance, ProviderKind, Thread, ThreadId,
    ThreadStatus, UserMessage,
};
use tokio_util::sync::CancellationToken;

use super::pal_groups::LaneOutcome;
use super::{HelperChain, Orchestrator};
use crate::pals::learning::{
    self, Conversation, ReviewCandidate, ReviewCheck, ReviewDecision, TidyPal, changed_skill_files, says_no_changes, started_run,
};
use crate::pals::{LinkRole, PalError};
use crate::schedules::wake::{self, WakeGate};

/// How long a review turn may run before it is stopped.
const REVIEW_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// How long one Pal's tidy turn may run (upstream: 3 min a candidate, at least 6).
const TIDY_TURN_TIMEOUT: Duration = Duration::from_secs(6 * 60);
/// How often the loop samples the clock and the session (the wake gate needs 30 s or less).
const LOOP_SAMPLE: Duration = Duration::from_secs(20);
/// How often a confirmed loop looks for due work.
const LOOK_EVERY: Duration = Duration::from_secs(120);
/// Messages counted before a count stops (enough for every threshold and the urgency).
const TIDY_COUNT_CAP: u32 = 1_000;
/// Longest run summary kept, in characters.
const SUMMARY_MAX_CHARS: usize = 300;
/// Conversations listed in a review or tidy prompt, newest first.
const CONVERSATIONS_LISTED: usize = 12;

fn clip(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// A person's turn: not a message from another thread or Pal, nor a batch of agent results.
pub(super) fn person_turn(payload: &EventPayload) -> bool {
    match payload {
        EventPayload::TurnStarted { message, .. } => !matches!(
            message.parts.first(),
            Some(
                koko_protocol::ContentPart::ThreadMessage { .. }
                    | koko_protocol::ContentPart::AgentResults { .. }
                    | koko_protocol::ContentPart::SystemRow { .. }
            )
        ),
        _ => false,
    }
}

impl Orchestrator {
    // ---- drafts ----

    /// `pals.drafts.create`: ask a model for a draft Pal and keep it for an hour.
    pub(crate) async fn pal_draft_create(&self, params: PalsDraftsCreateParams) -> Result<PalDraft> {
        let name = params.name.as_deref().map(str::trim).filter(|name| !name.is_empty());
        learning::check_draft_request(&params.description, name)?;
        let pals = self.pals();
        let _generating = pals.learning_runtime().drafts.start()?;
        let thread = self.pal_draft_thread()?;
        let prompt = learning::draft_prompt(name.unwrap_or_default(), params.description.trim());
        let settings = self.inner.settings.get();
        let mut kinds = vec![thread.provider.kind];
        if let Some(kind) = settings.title_provider {
            kinds.insert(0, kind);
        }
        kinds.push(ProviderKind::ClaudeCode);
        kinds.push(ProviderKind::Codex);
        let chain = HelperChain {
            feature: HelperTextFeature::PalDrafts,
            configured: settings.title_provider,
            budget: Some(learning::DRAFT_TIMEOUT),
        };
        let text = self
            .one_shot_chain(&thread, chain, kinds, &prompt, |text| learning::parse_draft(text).ok().map(|_| text.to_owned()))
            .await
            .map_err(|error| {
                tracing::warn!(%error, "could not draft a Pal");
                PalError::Invalid("Could not write a draft. Check that a model is signed in, then try again.".into())
            })?;
        let mut body = learning::parse_draft(&text).map_err(PalError::Invalid)?;
        body.name = learning::available_name(name.unwrap_or(&body.name), &pals.names()?);
        Ok(pals.learning_runtime().drafts.insert(Utc::now(), body))
    }

    /// The thread a draft's model call is made for: no thread exists yet, so it is the
    /// free-chat project with the default provider, which picks the account and folder.
    fn pal_draft_thread(&self) -> Result<Thread> {
        let project = self.ensure_free_chat_project()?;
        let settings = self.inner.settings.get();
        let now = Utc::now();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::nil(),
            "project_id": project.id,
            "title": "Pal draft",
            "provider": ProviderInstance::default_for(settings.default_provider),
            "permission_mode": PermissionMode::Supervised,
            "status": ThreadStatus::Idle,
            "cwd": project.path,
            "pinned": false,
            "created_at": now,
            "updated_at": now,
            "last_seq": 0,
        }))?;
        Ok(thread)
    }

    // ---- settings and Run review now ----

    pub(crate) fn pal_learning_get(&self, pal_id: PalId) -> Result<PalLearningState> {
        Ok(self.pals().learning_state(pal_id)?)
    }

    pub(crate) fn pal_learning_set(&self, params: PalsLearningSetParams) -> Result<PalLearningState> {
        Ok(self.pals().set_learning(params)?)
    }

    /// `pals.learning.run`: review a Pal now, whatever the thresholds say. Refused while
    /// the Pal is paused, its memory is off or a review of it is running.
    pub(crate) fn pal_learning_run_now(&self, pal_id: PalId) -> Result<PalLearningState> {
        let pal = self.pals().get(pal_id)?;
        if pal.status != PalStatus::Active {
            return Err(PalError::Invalid("This Pal is paused. Resume it to run a review.".into()).into());
        }
        if !pal.profile.capabilities.memory {
            return Err(PalError::Invalid("Turn on memory for this Pal to run a review.".into()).into());
        }
        if self.pals().learning_runtime().is_running(pal_id) {
            return Err(PalError::Conflict("A review of this Pal is already running.".into()).into());
        }
        let now = Utc::now();
        let row = self.pals().learning_row(pal_id)?;
        let candidate = ReviewCandidate { status: pal.status, memory_enabled: true, created_at: pal.created_at, row };
        let since = learning::messages_since(now, &candidate);
        let changed = self.pal_changed_files(pal_id, learning::files_baseline(&candidate.row));
        let context = learning::review_context(since, &changed);
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.pal_review(pal_id, now, true, context).await {
                tracing::warn!(%pal_id, %error, "the Pal's review did not run");
            }
        });
        let mut state = self.pals().learning_state(pal_id)?;
        state.running = true;
        Ok(state)
    }

    // ---- the clock ----

    /// The learning loop: sample the clock often enough for the wake gate, and look for
    /// due reviews and tidies every couple of minutes while the wake is confirmed.
    pub async fn pal_learning_run(self, shutdown: CancellationToken) {
        let started = Utc::now();
        let mut gate = WakeGate::new();
        let busy = Arc::new(AtomicBool::new(false));
        let mut last_look: Option<tokio::time::Instant> = None;
        loop {
            gate.observe(wake::sample_now());
            let due = last_look.is_none_or(|at| at.elapsed() >= LOOK_EVERY);
            if gate.is_confirmed() && due && !busy.swap(true, Ordering::SeqCst) {
                last_look = Some(tokio::time::Instant::now());
                let this = self.clone();
                let busy = busy.clone();
                // Off the loop, so the gate keeps sampling while a turn runs.
                tokio::spawn(async move {
                    // Cleared however the look ends, a panic included, so the loop never stops looking.
                    struct Done(Arc<AtomicBool>);
                    impl Drop for Done {
                        fn drop(&mut self) {
                            self.0.store(false, Ordering::SeqCst);
                        }
                    }
                    let _done = Done(busy);
                    let zone = jiff::tz::TimeZone::system();
                    this.pal_learning_tick(Utc::now(), &zone, started).await;
                });
            }
            let wait = if gate.is_confirmed() { LOOP_SAMPLE } else { wake::SAMPLE_WHILE_PENDING };
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    /// One look at the clock: each Pal's nightly review when it is due, then the weekly tidy.
    pub(crate) async fn pal_learning_tick(&self, now: DateTime<Utc>, zone: &jiff::tz::TimeZone, started: DateTime<Utc>) {
        let pals = match self.pals().list() {
            Ok(list) => list.pals,
            Err(error) => return tracing::warn!(%error, "could not list Pals for their learning review"),
        };
        for pal in pals {
            // No model, no review, and no failed run every night.
            if self.ensure_pal_has_model(pal.id).is_err() {
                continue;
            }
            let Ok(mut row) = self.pals().learning_row(pal.id) else { continue };
            learning::settle_stale(&mut row.last_review, self.pals().learning_runtime().is_running(pal.id));
            let candidate =
                ReviewCandidate { status: pal.status, memory_enabled: pal.profile.capabilities.memory, created_at: pal.created_at, row };
            let ReviewCheck::Evaluate { day, messages_since, files_since } = learning::review_check(now, zone, &candidate) else {
                continue;
            };
            if let Err(error) = self.pals().update_learning(pal.id, |row| row.checked_day = Some(day)) {
                tracing::warn!(pal_id = %pal.id, %error, "could not record the Pal's review check");
                continue;
            }
            let humans = self.pal_human_messages(pal.id, messages_since, now, learning::REVIEW_MIN_HUMAN_MESSAGES);
            let changed = self.pal_changed_files(pal.id, files_since);
            match learning::review_decision(now, &candidate.row, messages_since, humans, &changed) {
                ReviewDecision::Run(context) => {
                    if let Err(error) = self.pal_review(pal.id, now, false, context).await {
                        tracing::warn!(pal_id = %pal.id, %error, "the Pal's nightly review did not run");
                    }
                }
                ReviewDecision::Skip(reason) => tracing::debug!(pal_id = %pal.id, reason, "nightly review skipped"),
            }
        }
        match self.pals().tidy_state() {
            Ok(state) if learning::tidy_due(now, started, &state) => self.pal_tidy(now).await,
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "could not read the memory tidy state"),
        }
    }

    // ---- what a Pal has done ----

    /// The Pal's conversations a review reads, newest first: the main one, earlier ones,
    /// side threads and group chats (never its own review conversation, routines, or chat app
    /// conversations, where guests can write too).
    fn pal_conversations(&self, pal_id: PalId) -> Vec<Conversation> {
        let Ok(threads) = self.pals().threads(pal_id) else { return Vec::new() };
        threads
            .into_iter()
            .rev()
            .filter_map(|(thread_id, role)| {
                let label = match role {
                    LinkRole::Canonical => "main conversation",
                    LinkRole::History => "earlier conversation",
                    LinkRole::Thread => "side conversation",
                    LinkRole::Group => "group chat",
                    LinkRole::Routine | LinkRole::Review | LinkRole::Channel | LinkRole::ThreadConsultation => return None,
                };
                Some(Conversation { thread_id, label })
            })
            .take(CONVERSATIONS_LISTED)
            .collect()
    }

    /// Human messages to the Pal in `(since, until]`, counting up to `cap`: the person's own
    /// turns in its conversations (not messages from other threads or Pals) and what the
    /// user wrote in its group chats (upstream counts both).
    fn pal_human_messages(&self, pal_id: PalId, since: DateTime<Utc>, until: DateTime<Utc>, cap: u32) -> u32 {
        let mut count = 0;
        for (thread_id, role) in self.pals().threads(pal_id).unwrap_or_default() {
            if !matches!(role, LinkRole::Canonical | LinkRole::History | LinkRole::Thread) {
                continue;
            }
            let mut before = None;
            'pages: loop {
                let Ok(events) = self.inner.store.thread_message_events(thread_id, i64::MAX, before, 200) else { break };
                let Some(first) = events.first() else { break };
                let oldest_seq = first.seq;
                for event in events.iter().rev() {
                    if event.at <= since {
                        break 'pages;
                    }
                    if event.at <= until && person_turn(&event.payload) {
                        count += 1;
                        if count >= cap {
                            return count;
                        }
                    }
                }
                if events.len() <= 200 {
                    break;
                }
                before = Some(oldest_seq);
            }
        }
        for group in self.pals().groups_list().unwrap_or_default() {
            if !group.members.iter().any(|member| member.pal_id == pal_id) {
                continue;
            }
            for message in self.pals().group_messages_since(group.id, 0).unwrap_or_default() {
                if message.author == PalGroupAuthor::User && message.created_at > since && message.created_at <= until {
                    count += 1;
                    if count >= cap {
                        return count;
                    }
                }
            }
        }
        count
    }

    /// Memory entries and skill files changed after `after` (all of them without one).
    fn pal_changed_files(&self, pal_id: PalId, after: Option<DateTime<Utc>>) -> Vec<String> {
        let mut changed: Vec<String> = self
            .pals()
            .memory()
            .list(MemoryScope::Pal { pal_id })
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| after.is_none_or(|after| entry.updated_at > after))
            .map(|entry| format!("memories/{}.md", entry.name))
            .collect();
        changed.extend(changed_skill_files(&self.pals().home(pal_id), after));
        changed
    }

    /// What a run can change: the Pal's memory entries and skill files.
    fn pal_material(&self, pal_id: PalId) -> (BTreeSet<String>, BTreeSet<String>) {
        let memory = self
            .pals()
            .memory()
            .list(MemoryScope::Pal { pal_id })
            .unwrap_or_default()
            .into_iter()
            .map(|entry| format!("{}@{}", entry.name, entry.updated_at.timestamp_millis()))
            .collect();
        let skills = changed_skill_files(&self.pals().home(pal_id), None).into_iter().collect();
        (memory, skills)
    }

    /// Whether another conversation of the Pal moved while a run went on (its edits then
    /// wait for the next run, as the upstream watermarks do).
    fn pal_active_elsewhere(&self, pal_id: PalId, lane: ThreadId, since: DateTime<Utc>) -> bool {
        self.pals().threads(pal_id).unwrap_or_default().into_iter().any(|(thread_id, _)| {
            thread_id != lane && self.inner.store.thread_get(thread_id).ok().flatten().is_some_and(|thread| thread.updated_at > since)
        })
    }

    // ---- the runs ----

    /// The Pal's hidden review conversation, created the first time (or when the old one
    /// was archived or deleted). It may edit files (its skills) without asking; commands
    /// still ask.
    async fn pal_review_lane(&self, pal_id: PalId) -> Result<ThreadId> {
        let row = self.pals().learning_row(pal_id)?;
        if let Some(lane) = row.lane
            && let Some(thread) = self.inner.store.thread_get(lane)?
            && thread.status != ThreadStatus::Archived
            && self.pals().link_of(lane).is_some_and(|(owner, role)| owner == pal_id && role == LinkRole::Review)
        {
            return Ok(lane);
        }
        self.ensure_pal_has_model(pal_id)?;
        let pal = self.pals().get(pal_id)?;
        let model = pal.profile.capabilities.model.clone();
        let settings = self.inner.settings.get();
        let provider = model.provider.unwrap_or_else(|| ProviderInstance::default_for(settings.default_provider));
        let create = |mode: Option<PermissionMode>| -> Result<ThreadsCreateParams> {
            Ok(serde_json::from_value(serde_json::json!({
                "provider": provider,
                "model": model.model,
                "effort": model.effort,
                "permission_mode": mode,
                "title": format!("{} learning review", pal.profile.name.trim()),
            }))?)
        };
        // A harness that cannot take accept-edits starts with the default mode.
        let thread = match self.create_thread(create(Some(PermissionMode::AcceptEdits))?).await {
            Ok(thread) => thread,
            Err(_) => self.create_thread(create(None)?).await?,
        };
        if let Some(old) = row.lane
            && let Err(error) = self.pals().unlink(old)
        {
            tracing::warn!(thread_id = %old, %error, "could not unlink a Pal's old review conversation");
        }
        self.pals().link(pal_id, thread.id, LinkRole::Review)?;
        self.pals().update_learning(pal_id, |row| row.lane = Some(thread.id))?;
        self.pals().record_event(pal_id, "review_lane_created", Some(&thread.id.to_string()));
        Ok(thread.id)
    }

    /// Send `prompt` to the lane and wait for the turn, stopping it after `timeout`.
    async fn pal_learning_turn(&self, lane: ThreadId, prompt: String, timeout: Duration) -> LaneOutcome {
        let token = CancellationToken::new();
        tokio::select! {
            outcome = self.pal_group_dispatch(lane, UserMessage::text(prompt), &token, || {}) => outcome,
            () = tokio::time::sleep(timeout) => {
                token.cancel();
                self.pal_group_stop_lane(lane).await;
                LaneOutcome::Failed(PalGroupNotice::MemberTimeout, format!("It ran longer than {} minutes and was stopped.", timeout.as_secs() / 60))
            }
        }
    }

    /// Settle a run: the outcome from what changed, and a short summary.
    fn pal_settle_run(
        &self,
        pal_id: PalId,
        outcome: &LaneOutcome,
        before: &(BTreeSet<String>, BTreeSet<String>),
    ) -> (PalLearningOutcome, Option<String>) {
        match outcome {
            LaneOutcome::Failed(_, detail) => {
                let detail = if detail.trim().is_empty() { "The run did not finish." } else { detail.as_str() };
                (PalLearningOutcome::Failed, Some(clip(detail, SUMMARY_MAX_CHARS)))
            }
            LaneOutcome::Cancelled => (PalLearningOutcome::Failed, Some("The run was stopped.".into())),
            LaneOutcome::Reply(_) | LaneOutcome::Silent => {
                let changed = self.pal_material(pal_id) != *before;
                let summary = match outcome {
                    LaneOutcome::Reply(text) if !says_no_changes(text) => Some(clip(text, SUMMARY_MAX_CHARS)),
                    _ => None,
                };
                (if changed { PalLearningOutcome::Updated } else { PalLearningOutcome::NoChanges }, summary)
            }
        }
    }

    /// One nightly (or manual) review of a Pal, fired at `fired_at` with the check's context.
    async fn pal_review(&self, pal_id: PalId, fired_at: DateTime<Utc>, manual: bool, context: String) -> Result<()> {
        let pals = self.pals();
        let Some(running) = pals.learning_runtime().claim(pal_id) else {
            return Err(anyhow!("a review of this Pal is already running"));
        };
        let result = self.pal_review_claimed(pal_id, fired_at, manual, context).await;
        if let Err(error) = &result {
            let summary = clip(&error.to_string(), SUMMARY_MAX_CHARS);
            let mut run = started_run(PalLearningJob::Review, fired_at, manual);
            run.finished_at = Some(Utc::now());
            run.outcome = PalLearningOutcome::Failed;
            run.summary = Some(summary);
            if let Err(error) = pals.update_learning(pal_id, |row| row.last_review = Some(run)) {
                tracing::warn!(%pal_id, %error, "could not record the Pal's failed review");
            }
        }
        // Clients re-read now that the run is no longer marked running.
        drop(running);
        if let Err(error) = pals.update_learning(pal_id, |_| {}) {
            tracing::debug!(%pal_id, %error, "could not announce the end of the Pal's review");
        }
        result
    }

    async fn pal_review_claimed(&self, pal_id: PalId, fired_at: DateTime<Utc>, manual: bool, context: String) -> Result<()> {
        let pals = self.pals();
        let pal = pals.get(pal_id)?;
        // Checked again here: the Pal may have been paused or its memory turned off since.
        if pal.status != PalStatus::Active || !pal.profile.capabilities.memory {
            return Err(anyhow!("the Pal is paused or its memory is off"));
        }
        pals.update_learning(pal_id, |row| row.last_review = Some(started_run(PalLearningJob::Review, fired_at, manual)))?;
        let lane = self.pal_review_lane(pal_id).await?;
        let home = pals.home(pal_id).to_string_lossy().into_owned();
        let prompt = learning::review_prompt(&pal.profile.name, pal_id, &home, &context, &self.pal_conversations(pal_id));
        let before = self.pal_material(pal_id);
        let outcome = self.pal_learning_turn(lane, prompt, REVIEW_TIMEOUT).await;
        let finished = Utc::now();
        let (result, summary) = self.pal_settle_run(pal_id, &outcome, &before);
        let concurrent = self.pal_active_elsewhere(pal_id, lane, fired_at);
        pals.update_learning(pal_id, |row| {
            let mut run = started_run(PalLearningJob::Review, fired_at, manual);
            run.finished_at = Some(finished);
            run.outcome = result;
            run.summary = summary;
            row.last_review = Some(run);
            // Only a finished review moves the watermarks; a failed one leaves the material for the next.
            if result != PalLearningOutcome::Failed {
                row.reviewed_at = Some(fired_at);
                let since = if concurrent { fired_at } else { finished };
                row.files_since = row.files_since.max(Some(since));
            }
        })?;
        pals.record_event(pal_id, "learning_review", Some(&format!("{result:?}")));
        Ok(())
    }

    /// The weekly tidy: pick the Pals with the most backlog (at most four) and run the upstream
    /// tidy as each one's own turn.
    async fn pal_tidy(&self, now: DateTime<Utc>) {
        let pals = self.pals();
        let Some(_tidy) = pals.learning_runtime().claim_tidy() else { return };
        let state = match pals.update_tidy_state(|state| {
            state.checked_at = Some(now);
            if state.baseline_at.is_none() {
                state.baseline_at = Some(now - learning::TIDY_FILE_CHANGE_MIN_AGE);
            }
        }) {
            Ok(state) => state,
            Err(error) => return tracing::warn!(%error, "could not record the memory tidy check"),
        };
        let list = match pals.list() {
            Ok(list) => list.pals,
            Err(error) => return tracing::warn!(%error, "could not list Pals for the memory tidy"),
        };
        let mut candidates = Vec::new();
        let mut outlines = Vec::new();
        for pal in list.iter().filter(|pal| pal.status == PalStatus::Active) {
            let Ok(row) = pals.learning_row(pal.id) else { continue };
            let memory_enabled = pal.profile.capabilities.memory;
            let messages_since = learning::tidy_messages_since(now, &state, row.tidy_reviewed_at);
            let baseline = row.tidy_reviewed_at.max(row.tidy_files_since).or(state.baseline_at);
            let index = if memory_enabled {
                pals.memory().render_index(MemoryScope::Pal { pal_id: pal.id }).unwrap_or_default()
            } else {
                String::new()
            };
            let core_index_bytes =
                if memory_enabled { pals.memory().index_bytes(MemoryScope::Pal { pal_id: pal.id }).unwrap_or_default() } else { 0 };
            if !index.is_empty() {
                outlines.push((pal.id, pal.profile.name.clone(), index.chars().take(400).collect::<String>()));
            }
            let changed = self.pal_changed_files(pal.id, baseline);
            let (changed_memory, changed_skills): (Vec<String>, Vec<String>) =
                changed.into_iter().partition(|path| path.starts_with("memories/"));
            candidates.push(TidyPal {
                pal_id: pal.id,
                name: pal.profile.name.clone(),
                memory_enabled,
                human_messages: if memory_enabled { self.pal_human_messages(pal.id, messages_since, now, TIDY_COUNT_CAP) } else { 0 },
                messages_since,
                changed_memory: if memory_enabled { changed_memory } else { Vec::new() },
                changed_skills,
                core_index_bytes,
                core_preview: index.chars().take(600).collect(),
                conversations: self.pal_conversations(pal.id),
                reviewed_at: row.tidy_reviewed_at,
            });
        }
        let (selected, omitted) = learning::tidy_candidates(now, &candidates, false);
        if selected.is_empty() {
            return;
        }
        let mut failed = false;
        for candidate in selected {
            if let Err(error) = self.pal_tidy_one(&candidate, omitted, &outlines).await {
                tracing::warn!(pal_id = %candidate.pal_id, %error, "the memory tidy of a Pal did not run");
                failed = true;
            }
        }
        let finished = Utc::now();
        if let Err(error) = pals.update_tidy_state(|state| {
            if failed {
                state.last_error_at = Some(finished);
            } else {
                state.last_run_at = Some(finished);
                state.last_error_at = None;
            }
        }) {
            tracing::warn!(%error, "could not record the memory tidy run");
        }
    }

    async fn pal_tidy_one(&self, candidate: &TidyPal, omitted: usize, outlines: &[(PalId, String, String)]) -> Result<()> {
        let pals = self.pals();
        let pal_id = candidate.pal_id;
        let Some(running) = pals.learning_runtime().claim(pal_id) else {
            return Err(anyhow!("a review of this Pal is running"));
        };
        let started = Utc::now();
        pals.update_learning(pal_id, |row| row.last_tidy = Some(started_run(PalLearningJob::Tidy, started, false)))?;
        let run = async {
            let lane = self.pal_review_lane(pal_id).await?;
            let home = pals.home(pal_id).to_string_lossy().into_owned();
            let prompt = learning::tidy_prompt(candidate, &home, omitted, outlines);
            let before = self.pal_material(pal_id);
            let outcome = self.pal_learning_turn(lane, prompt, TIDY_TURN_TIMEOUT).await;
            Ok::<_, anyhow::Error>((lane, self.pal_settle_run(pal_id, &outcome, &before)))
        };
        let (lane, (result, summary)) = match run.await {
            Ok(done) => done,
            Err(error) => (ThreadId::nil(), (PalLearningOutcome::Failed, Some(clip(&error.to_string(), SUMMARY_MAX_CHARS)))),
        };
        let finished = Utc::now();
        let concurrent = self.pal_active_elsewhere(pal_id, lane, started);
        drop(running);
        pals.update_learning(pal_id, |row| {
            let mut run = started_run(PalLearningJob::Tidy, started, false);
            run.finished_at = Some(finished);
            run.outcome = result;
            run.summary = summary;
            row.last_tidy = Some(run);
            if result != PalLearningOutcome::Failed {
                row.tidy_reviewed_at = row.tidy_reviewed_at.max(Some(started));
                row.tidy_files_since = row.tidy_files_since.max(Some(if concurrent { started } else { finished }));
            }
        })?;
        pals.record_event(pal_id, "memory_tidy", Some(&format!("{result:?}")));
        if result == PalLearningOutcome::Failed {
            return Err(anyhow!("the tidy turn failed"));
        }
        Ok(())
    }
}
