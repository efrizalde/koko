//! First-turn prewarm (#116): while the first message of a new local chat
//! is being written, start the provider session that message would use, so
//! sending does not pay the full startup cost.
//!
//! The client names only what the composer displays (project, provider,
//! model, effort, mode, worktree choice) plus the client-chosen thread id
//! its `threads.create` will carry. The daemon derives the session start
//! from its own state exactly as the first turn would, and starts it early
//! only when that start can be predicted exactly: a local project or free
//! chat with no worktree to create, no branch to switch, and no additional
//! folders to grant, a usable provider account, and a workspace that is
//! already there. Anything else prewarms nothing. No draft text ever
//! reaches the daemon or the provider before send: the params name only
//! the displayed project, provider, model, effort, and mode.
//!
//! A prewarmed session sits detached (spawned, not installed, its provider
//! events buffered) keyed by the predicted thread id. The first turn adopts
//! it only when its start is identical to the prediction, fingerprint and
//! all; any difference discards it and starts normally. Prewarm is a
//! prediction, never an authority: a failed, expired, or discarded prewarm
//! changes nothing the user sees, it only loses the head start.
//!
//! Prewarms count against the warm-session cap
//! (`background.max_idle_sessions`), never evict a real thread's session to
//! make room, expire when the draft is abandoned, and are released when the
//! draft's parameters change. At most one per draft, and at most
//! [`PREWARM_MAX`] at once however generous the cap is.

use super::*;
use sha2::{Digest, Sha256};

/// How long a draft's prewarmed session waits for its first message. The
/// composer refreshes it while the draft is open; an abandoned draft's
/// session is released by the maintenance sweep within one interval of
/// this.
pub(super) const PREWARM_TTL: Duration = Duration::from_secs(5 * 60);

/// Most prewarmed draft sessions at once, whatever the warm cap allows.
/// Each one is a real provider process held for a message that may never
/// be sent, so the bound stays strict.
const PREWARM_MAX: usize = 2;

/// One draft's predicted session, starting or warm.
pub(super) struct Prewarm {
    predicted: Thread,
    fingerprint: String,
    started: SessionActivityTime,
    /// Which spawn this entry waits for, so a superseded spawn completing
    /// late closes its session instead of replacing the newer entry.
    generation: Uuid,
    state: PrewarmState,
}

enum PrewarmState {
    /// The spawn is running in its own task, which moves the entry to
    /// `Ready` (or removes it on failure) and then flips `done`.
    /// Discarding the entry tells that task to close whatever it started.
    Spawning(tokio::sync::watch::Receiver<bool>),
    Ready {
        detached: DetachedSession,
    },
}

/// How a first turn's session start related to a prewarm, for the
/// turn-startup timing log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PrewarmOutcome {
    /// The prewarmed session was adopted; `age_ms` is how long before the
    /// turn it started, the head start the turn did not pay for.
    Hit { age_ms: u64 },
    /// A prewarm existed for this thread but was not adopted.
    Miss { reason: &'static str },
    /// No prewarm was waiting for this thread.
    None,
}

impl PrewarmOutcome {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Hit { .. } => "hit",
            Self::Miss { .. } => "miss",
            Self::None => "none",
        }
    }

    pub(super) fn age_ms(self) -> u64 {
        match self {
            Self::Hit { age_ms } => age_ms,
            _ => 0,
        }
    }

    pub(super) fn miss_reason(self) -> &'static str {
        match self {
            Self::Miss { reason } => reason,
            _ => "",
        }
    }
}

impl Orchestrator {
    /// `threads.prewarm`: start (or refresh, or replace) the session a
    /// draft's first message would use. Never an error for an ineligible
    /// draft: the result says why nothing started, and the composer shows
    /// nothing either way.
    pub async fn prewarm_thread(&self, params: methods::ThreadsPrewarmParams) -> methods::ThreadsPrewarmResult {
        match self.prewarm_thread_inner(params).await {
            Ok(result) => result,
            Err(reason) => methods::ThreadsPrewarmResult { prewarmed: false, reason: Some(reason) },
        }
    }

    async fn prewarm_thread_inner(&self, params: methods::ThreadsPrewarmParams) -> Result<methods::ThreadsPrewarmResult, String> {
        let thread_id = params.thread_id;
        if thread_id.is_nil() {
            return Err("thread_id must be a UUID other than the nil UUID".into());
        }
        if !self.inner.settings.get().background.prewarm_first_turn {
            self.discard_prewarm(thread_id, "prewarm is off").await;
            return Err("prewarm is off in Background settings".into());
        }
        // A thread that already exists has its own row as the authority;
        // prewarming predicts a thread that has not been created yet.
        if self.inner.store.thread_get(thread_id).map_err(|error| error.to_string())?.is_some()
            || self.inner.sessions.lock().await.contains_key(&thread_id)
        {
            self.discard_prewarm(thread_id, "thread already exists").await;
            return Err("the thread already exists".into());
        }
        let predicted = match self.predict_prewarm(&params).await {
            Ok(predicted) => predicted,
            Err(reason) => {
                // The draft changed into a shape that cannot be predicted:
                // whatever was warming for the old shape is released.
                self.discard_prewarm(thread_id, "draft is no longer predictable").await;
                return Err(reason);
            }
        };
        // Warm first, bounded, so the fingerprint sees the index the spawn will read.
        self.warm_project_memory(&predicted).await;
        let fingerprint = self.prewarm_fingerprint(&predicted).map_err(|error| error.to_string())?;
        // The same prediction again (the composer refreshing a long
        // composition, or re-rendering): keep the session, restart its
        // expiry, spawn nothing.
        {
            let mut prewarms = self.inner.prewarms.lock().await;
            if let Some(existing) = prewarms.get_mut(&thread_id)
                && existing.fingerprint == fingerprint
            {
                existing.started = SessionActivityTime::now();
                return Ok(methods::ThreadsPrewarmResult { prewarmed: true, reason: None });
            }
        }
        if !self.prewarm_has_room(thread_id).await {
            return Err("the warm-session limit is full".into());
        }
        // A changed prediction replaces the old session: at most one
        // prewarm per draft, and the old parameters never linger.
        self.discard_prewarm(thread_id, "draft parameters changed").await;
        let generation = Uuid::now_v7();
        let (done_sender, done) = tokio::sync::watch::channel(false);
        self.inner.prewarms.lock().await.insert(
            thread_id,
            Prewarm {
                predicted: predicted.clone(),
                fingerprint,
                started: SessionActivityTime::now(),
                generation,
                state: PrewarmState::Spawning(done),
            },
        );
        let this = self.clone();
        tokio::spawn(async move {
            let result = this.spawn_detached_retrying(&predicted).await;
            // Land the session in its entry, unless the draft moved on
            // (discarded, expired, or replaced) while it started: then
            // close what was started instead of leaking it. A failure
            // removes the entry, freeing the cap and letting a refresh
            // retry; the real turn never sees a prewarm failure.
            let mut orphan = None;
            {
                let mut prewarms = this.inner.prewarms.lock().await;
                match prewarms.get_mut(&thread_id) {
                    Some(entry) if entry.generation == generation => match result {
                        Ok(detached) => entry.state = PrewarmState::Ready { detached },
                        Err(error) => {
                            tracing::debug!(thread_id = %thread_id, %error, "prewarmed session failed to start");
                            prewarms.remove(&thread_id);
                        }
                    },
                    _ => orphan = result.ok(),
                }
            }
            if let Some(detached) = orphan {
                this.close_detached(&predicted, detached).await;
            }
            let _ = done_sender.send(true);
        });
        Ok(methods::ThreadsPrewarmResult { prewarmed: true, reason: None })
    }

    /// `threads.prewarm_cancel`: the draft was abandoned or navigated away
    /// from. A session already adopted by its thread is not touched.
    pub async fn cancel_prewarm(&self, thread_id: ThreadId) -> bool {
        self.discard_prewarm(thread_id, "draft abandoned").await
    }

    /// The project a draft's prewarm predicted, for the cancel call's
    /// access check. `None` when no prewarm is waiting.
    pub async fn prewarm_project(&self, thread_id: ThreadId) -> Option<ProjectId> {
        self.inner.prewarms.lock().await.get(&thread_id).map(|prewarm| prewarm.predicted.project_id)
    }

    /// Derive the thread the first turn would start, exactly as
    /// `create_thread_with_id` plus the first send's target resolution
    /// would, or say why that start cannot be predicted. The returned
    /// thread is never persisted; it only carries the session start.
    async fn predict_prewarm(&self, params: &methods::ThreadsPrewarmParams) -> Result<Thread, String> {
        if self.shutting_down() || self.inner.drain.is_draining() {
            return Err("the daemon is stopping".into());
        }
        let free_chat = params.project_id.is_none_or(is_free_chat_project);
        let project = match params.project_id {
            Some(project_id) => self
                .inner
                .store
                .project_get(project_id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| "project not found".to_string())?,
            None => self.ensure_free_chat_project().map_err(|error| error.to_string())?,
        };
        if project.kind == ProjectKind::Group {
            return Err("group projects are not prewarmed".into());
        }
        if !project.roots.is_empty() {
            // The draft may narrow the project's additional folders, and
            // the prewarm params do not carry that choice. Warming with
            // the full set could grant a folder the draft excluded.
            return Err("projects with additional folders are not prewarmed".into());
        }
        let settings = self.inner.settings.get();
        let permission_mode =
            params.permission_mode.unwrap_or_else(|| default_provider_permission(params.provider.kind, settings.default_permission_mode));
        // The refused starts: exactly the checks the create would run
        // before anything exists, so a draft whose first turn would be
        // refused warms nothing.
        self.validate_mode(&params.provider, None, permission_mode).map_err(|error| error.to_string())?;
        let configured_model = settings.providers.get(&params.provider.kind).and_then(|provider| provider.model.clone());
        let selected_model = params.model.as_deref().or(configured_model.as_deref());
        self.validate_provider_selection(project.id, &params.provider, selected_model, params.effort.as_deref())
            .await
            .map_err(|error| error.to_string())?;
        if free_chat && (params.use_worktree == Some(true) || params.base_branch.is_some()) {
            return Err("free chats cannot use a worktree or branch".into());
        }
        let use_worktree =
            if free_chat { false } else { params.use_worktree.or(project.worktrees_default).unwrap_or(settings.worktrees_default) };
        if use_worktree {
            // The worktree folder does not exist until the create makes it,
            // and making it early would leave visible state behind for a
            // draft that may never send.
            return Err("worktree chats are not prewarmed".into());
        }
        let base_branch = params.base_branch.as_deref().map(str::trim).filter(|branch| !branch.is_empty());
        // A local composer create switches the checkout first: to the
        // picked branch, or to the remembered one when none is picked.
        // Only a checkout already on that branch starts where the
        // prediction says, so anything else warms nothing.
        let switch_to = match base_branch {
            Some(branch) => Some(branch.to_string()),
            None if free_chat => None,
            None => self.remembered_base(&project, None, Path::new(&project.path)).await,
        };
        if let Some(branch) = switch_to
            && Repo::new(&project.path).current_branch().await.as_deref() != Some(branch.as_str())
        {
            return Err("a branch switch is not prewarmed".into());
        }
        if self.inner.drivers.get(params.provider.kind).is_none() {
            return Err("the provider is not available in this build".into());
        }
        if self.harness_updating(params.provider.kind) {
            return Err("the provider is updating".into());
        }
        // The account the first send would resolve: the pinned or named
        // one, else the project's default account for this provider.
        let raw_provider = settings.providers.get(&params.provider.kind).cloned().unwrap_or_default();
        let chosen = (params.pin_account || params.provider.instance != "default").then(|| params.provider.instance.clone());
        let provider = ProviderInstance {
            kind: params.provider.kind,
            instance: crate::provider_accounts::resolve(&raw_provider, Some(&project.path), chosen.as_deref()),
        };
        if let Some(reason) = self.unavailable_reason(&provider) {
            return Err(reason);
        }
        let cwd = if free_chat {
            self.create_free_chat_folder(&project, params.thread_id).map_err(|error| error.to_string())?.to_string_lossy().into_owned()
        } else {
            project.path.clone()
        };
        if !Path::new(&cwd).is_dir() {
            return Err("the workspace folder is unavailable".into());
        }
        let now = Utc::now();
        let branch = if free_chat { None } else { Repo::new(&cwd).current_branch().await };
        Ok(Thread {
            id: params.thread_id,
            project_id: project.id,
            title: DEFAULT_TITLE.to_string(),
            model: params.model.clone().or(configured_model),
            effort: params.effort.clone(),
            permission_mode,
            provider,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd,
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            roots: Vec::new(),
            forked_from: None,
        })
    }

    /// Everything a session start reads that the session identity does not
    /// already cover, hashed: the binary, the guide and tool surface, the
    /// instructions text, and the compaction launch. Adoption requires the
    /// fingerprint recomputed for the real thread to match the predicted
    /// one, so a settings or brief change during composition discards the
    /// prewarm instead of starting the turn on stale inputs.
    fn prewarm_fingerprint(&self, thread: &Thread) -> Result<String> {
        let settings = self.inner.settings.get();
        let instructions = self.session_instructions(thread)?.map(|instructions| instructions.text);
        let compaction = self.compaction_launch(&thread.provider);
        let input = serde_json::to_vec(&(
            self.session_identity(thread)?,
            &thread.roots,
            &thread.branch,
            self.binary_for(thread.provider.kind),
            settings.tell_agents_about_koko,
            self.inner.native_tools.is_some(),
            self.computer_available(thread),
            self.remote_hub().is_some_and(|hub| !hub.targets().is_empty()),
            compaction.auto_compact_tokens,
            compaction.decline_resume_prompt,
            instructions,
            self.has_project_memory(thread),
            (thread.provider.kind == ProviderKind::Antigravity).then_some(settings.antigravity.koko_tools),
        ))?;
        let bytes = Sha256::digest(input);
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    /// Whether the thread a first turn is starting for is the thread the
    /// prewarm predicted, in every field the session start reads. The
    /// fingerprint covers the rest.
    fn prewarm_matches(predicted: &Thread, thread: &Thread) -> bool {
        predicted.id == thread.id
            && predicted.project_id == thread.project_id
            && predicted.cwd == thread.cwd
            && predicted.provider == thread.provider
            && predicted.model == thread.model
            && predicted.effort == thread.effort
            && predicted.permission_mode == thread.permission_mode
            && predicted.branch == thread.branch
            && thread.worktree.is_none()
            && thread.members.is_empty()
            && thread.roots.is_empty()
            && thread.comparison_group_id.is_none()
            && thread.interaction_mode == predicted.interaction_mode
            && thread.provider_session_id.is_none()
            && thread.coordinator_project_id.is_none()
            && thread.delegation.is_none()
            && thread.subagent.is_none()
            && thread.inbound.is_none()
            && thread.moved.is_none()
            && thread.parent_thread_id.is_none()
    }

    /// Whether another prewarm fits: prewarms count against the warm cap
    /// alongside parked and retained sessions, and never evict one of
    /// those to make room. The sweep enforces the cap strictly; this is
    /// the admission check that keeps a draft from starting past it.
    async fn prewarm_has_room(&self, thread_id: ThreadId) -> bool {
        let cap = self.inner.settings.get().background.idle_session_cap();
        let prewarms = self.inner.prewarms.lock().await;
        let others = prewarms.keys().filter(|id| **id != thread_id).count();
        if others >= PREWARM_MAX {
            return false;
        }
        let Some(cap) = cap else { return true };
        drop(prewarms);
        let parked = self.session_activity().await.map(|activity| activity.idle).unwrap_or(usize::MAX);
        let retained = self.inner.retained_sessions.lock().await.len();
        // `parked` already counts the prewarms themselves; this draft's own
        // entry, if any, is being replaced rather than added.
        let replacing = usize::from(self.inner.prewarms.lock().await.contains_key(&thread_id));
        (parked + retained).saturating_sub(replacing) < cap
    }

    /// Adopt the prewarmed session for `thread`'s first turn when its start
    /// is identical to the prediction. Anything else discards the prewarm
    /// and reports a miss; the caller then starts normally.
    pub(super) async fn adopt_prewarm(&self, thread: &Thread, startup_turn: Option<TurnId>) -> (Option<Arc<LiveSession>>, PrewarmOutcome) {
        // A spawn still in flight is the head start itself: wait for it to
        // land rather than starting a second session beside it. It settles
        // into `Ready`, or removes itself on failure.
        let mut waited = false;
        let prewarm = loop {
            let waiting = {
                let prewarms = self.inner.prewarms.lock().await;
                match prewarms.get(&thread.id) {
                    None => return (None, if waited { PrewarmOutcome::Miss { reason: "failed" } } else { PrewarmOutcome::None }),
                    Some(entry) => match &entry.state {
                        PrewarmState::Spawning(done) => Some(done.clone()),
                        PrewarmState::Ready { .. } => None,
                    },
                }
            };
            match waiting {
                Some(mut done) => {
                    waited = true;
                    if let Some(turn_id) = startup_turn {
                        self.begin_session_startup(thread, turn_id, methods::SessionStartupPhase::Starting);
                    }
                    // A spawn that never settles must not hold the turn
                    // hostage: discard it and start cold instead.
                    if tokio::time::timeout(RELEASE_WAIT, done.wait_for(|settled| *settled)).await.is_err() {
                        self.discard_prewarm(thread.id, "prewarm spawn did not settle").await;
                        return (None, PrewarmOutcome::Miss { reason: "failed" });
                    }
                }
                None => match self.inner.prewarms.lock().await.remove(&thread.id) {
                    Some(prewarm) => break prewarm,
                    // Discarded between the peek and the take.
                    None => return (None, PrewarmOutcome::Miss { reason: "failed" }),
                },
            }
        };
        let age_ms = prewarm.started.idle_for(Instant::now(), SystemTime::now()).as_millis() as u64;
        if prewarm.started.idle_for(Instant::now(), SystemTime::now()) >= PREWARM_TTL {
            self.close_prewarm(prewarm, "expired").await;
            return (None, PrewarmOutcome::Miss { reason: "expired" });
        }
        let identical = Self::prewarm_matches(&prewarm.predicted, thread)
            && self.prewarm_fingerprint(thread).is_ok_and(|fingerprint| fingerprint == prewarm.fingerprint);
        if !identical {
            self.close_prewarm(prewarm, "the first turn starts differently than predicted").await;
            return (None, PrewarmOutcome::Miss { reason: "changed" });
        }
        let PrewarmState::Ready { detached } = prewarm.state else { unreachable!("adoption waits for the spawn to settle first") };
        if detached.live.is_released() {
            self.close_detached(&prewarm.predicted, detached).await;
            return (None, PrewarmOutcome::Miss { reason: "failed" });
        }
        // A provider that exited while warming left its exit in the
        // buffered events; adopting it would fail the turn a cold start
        // would have served. Drain what is buffered, refuse an exited
        // session, and replay the rest ahead of the live stream in order.
        let mut detached = detached;
        let mut buffered = Vec::new();
        let mut buffered_ready = false;
        while let Ok(event) = detached.events.try_recv() {
            if matches!(event, DriverEvent::Exited { .. }) {
                self.close_detached(&prewarm.predicted, detached).await;
                return (None, PrewarmOutcome::Miss { reason: "failed" });
            }
            if matches!(event, DriverEvent::SessionBound { .. } | DriverEvent::ResponseStarted) {
                buffered_ready = true;
            }
            buffered.push(event);
        }
        if buffered_ready {
            detached.live.provider_ready.store(true, Ordering::Release);
        }
        if !buffered.is_empty() {
            let (sender, receiver) = tokio::sync::mpsc::channel(1024);
            let mut original = std::mem::replace(&mut detached.events, receiver);
            tokio::spawn(async move {
                for event in buffered {
                    if sender.send(event).await.is_err() {
                        return;
                    }
                }
                while let Some(event) = original.recv().await {
                    if sender.send(event).await.is_err() {
                        break;
                    }
                }
            });
        }
        if !detached.live.provider_ready.load(Ordering::Acquire)
            && let Some(turn_id) = startup_turn
        {
            self.begin_session_startup(thread, turn_id, methods::SessionStartupPhase::Starting);
        }
        match self.install_session(thread, detached).await {
            Ok(live) => {
                tracing::info!(
                    target: "koko::turn_startup",
                    thread_id = %thread.id,
                    provider = %thread.provider.kind,
                    prewarm = "hit",
                    prewarm_age_ms = age_ms,
                    phase = "prewarm_adopted",
                );
                (Some(live), PrewarmOutcome::Hit { age_ms })
            }
            Err(error) => {
                tracing::debug!(thread_id = %thread.id, %error, "prewarmed session could not be installed; starting normally");
                (None, PrewarmOutcome::Miss { reason: "failed" })
            }
        }
    }

    /// Drop a draft's prewarm, closing its session. `false` when none was
    /// waiting (already adopted, expired, or never started).
    pub(super) async fn discard_prewarm(&self, thread_id: ThreadId, reason: &str) -> bool {
        let Some(prewarm) = self.inner.prewarms.lock().await.remove(&thread_id) else { return false };
        self.close_prewarm(prewarm, reason).await;
        true
    }

    /// A thread was just created: if a prewarm predicted a different start
    /// than the row that landed, release it now instead of holding the
    /// process until the first send or the expiry.
    pub(super) async fn discard_mismatched_prewarm(&self, thread: &Thread) {
        let mismatched = {
            let prewarms = self.inner.prewarms.lock().await;
            prewarms.get(&thread.id).is_some_and(|prewarm| {
                !Self::prewarm_matches(&prewarm.predicted, thread)
                    || !self.prewarm_fingerprint(thread).is_ok_and(|fingerprint| fingerprint == prewarm.fingerprint)
            })
        };
        if mismatched {
            self.discard_prewarm(thread.id, "the created thread starts differently than predicted").await;
        }
    }

    /// Close a prewarm's session and clean up what predicting it created.
    /// A still-spawning session is closed by its spawn task when it finds
    /// its entry gone, unless `wait` asks to see it through (shutdown
    /// and harness updates, where the process must be gone before the
    /// daemon or the binary moves on).
    async fn close_prewarm(&self, prewarm: Prewarm, reason: &str) {
        self.close_prewarm_waiting(prewarm, reason, false).await;
    }

    async fn close_prewarm_waiting(&self, prewarm: Prewarm, reason: &str, wait: bool) {
        tracing::debug!(thread_id = %prewarm.predicted.id, reason, "releasing a prewarmed session");
        match prewarm.state {
            PrewarmState::Ready { detached } => self.close_detached(&prewarm.predicted, detached).await,
            PrewarmState::Spawning(mut done) => {
                if wait {
                    // The entry is already out of the map, so the spawn
                    // task closes what it started when it lands; wait for
                    // that landing before returning.
                    let _ = done.wait_for(|settled| *settled).await;
                }
                // Without waiting, removing the entry was the signal: the
                // spawn task closes what it started (see `prewarm_thread`).
                self.cleanup_predicted(&prewarm.predicted);
            }
        }
    }

    async fn close_detached(&self, predicted: &Thread, detached: DetachedSession) {
        let live = detached.live;
        live.mark_released();
        self.revoke_native_session(&live);
        if let Err(error) = live.session.close().await {
            tracing::debug!(thread_id = %predicted.id, %error, "prewarmed session did not close cleanly");
        }
        self.cleanup_predicted(predicted);
    }

    /// Undo what predicting a draft created, when no thread landed for it:
    /// the free-chat folder (only while it is still empty) and the profile
    /// binding a detached spawn recorded. A created thread keeps both;
    /// they are its own now.
    fn cleanup_predicted(&self, predicted: &Thread) {
        if self.inner.store.thread_get(predicted.id).ok().flatten().is_some() {
            return;
        }
        if is_free_chat_project(predicted.project_id) {
            // `remove_dir` only succeeds on an empty folder: anything the
            // provider wrote while warming stays for the create that
            // reuses this id, rather than being deleted under it.
            let _ = std::fs::remove_dir(&predicted.cwd);
        }
        if predicted.provider.kind == ProviderKind::Omp {
            let _ = self.inner.store.meta_set(&format!("omp_profile:{}", predicted.id), "");
        }
    }

    /// Spawn a detached session, retrying a transient start failure the
    /// way a real turn's spawn does.
    async fn spawn_detached_retrying(&self, thread: &Thread) -> Result<DetachedSession> {
        let mut attempt = 0;
        loop {
            match self.spawn_detached(thread, None, false).await {
                Ok(detached) => return Ok(detached),
                Err(error) => {
                    let transient = error.downcast_ref::<koko_drivers::DriverError>().is_some_and(|error| error.is_transient_start());
                    if !transient || attempt + 1 >= SPAWN_ATTEMPTS {
                        return Err(error);
                    }
                    tokio::time::sleep(spawn_backoff(attempt)).await;
                    attempt += 1;
                }
            }
        }
    }

    /// The maintenance sweep's prewarm pass: release expired prewarms (and
    /// every prewarm when the setting was turned off), so an abandoned
    /// draft never holds a provider process past its expiry.
    pub(super) async fn expire_prewarms(&self, policy: &BackgroundSettings, saving_power: bool, now: Instant, wall_now: SystemTime) {
        let limit = if saving_power { BackgroundSettings::BATTERY_SESSION_IDLE } else { PREWARM_TTL };
        let expired: Vec<ThreadId> = {
            let prewarms = self.inner.prewarms.lock().await;
            prewarms
                .iter()
                .filter(|(_, prewarm)| !policy.prewarm_first_turn || prewarm.started.idle_for(now, wall_now) >= limit)
                .map(|(thread_id, _)| *thread_id)
                .collect()
        };
        for thread_id in expired {
            self.discard_prewarm(thread_id, "draft abandoned").await;
        }
    }

    /// Release the oldest prewarms past `excess`, for the sweep's warm-cap
    /// accounting: a draft's session goes before a real thread's parked
    /// one. Returns how many were released.
    pub(super) async fn trim_prewarms(&self, excess: usize) -> usize {
        let mut oldest: Vec<(Instant, ThreadId)> = {
            let prewarms = self.inner.prewarms.lock().await;
            prewarms.iter().map(|(thread_id, prewarm)| (prewarm.started.monotonic, *thread_id)).collect()
        };
        oldest.sort();
        let mut released = 0;
        for (_, thread_id) in oldest.into_iter().take(excess) {
            if self.discard_prewarm(thread_id, "warm-session limit").await {
                released += 1;
            }
        }
        released
    }

    pub(super) async fn prewarm_count(&self) -> usize {
        self.inner.prewarms.lock().await.len()
    }

    /// A harness update is about to replace `kind`'s binary: its prewarmed
    /// sessions hold the old one, so they close first, seeing any spawn
    /// still in flight through to its close.
    pub(super) async fn discard_prewarms_for_kind(&self, kind: ProviderKind) {
        let waiting: Vec<Prewarm> = {
            let mut prewarms = self.inner.prewarms.lock().await;
            let ids: Vec<ThreadId> =
                prewarms.iter().filter(|(_, prewarm)| prewarm.predicted.provider.kind == kind).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| prewarms.remove(&id)).collect()
        };
        for prewarm in waiting {
            self.close_prewarm_waiting(prewarm, "the provider is updating", true).await;
        }
    }

    /// The daemon is stopping: close every prewarmed session, seeing
    /// spawns still in flight through to their close.
    pub(super) async fn close_all_prewarms(&self) {
        let waiting: Vec<Prewarm> = self.inner.prewarms.lock().await.drain().map(|(_, prewarm)| prewarm).collect();
        for prewarm in waiting {
            self.close_prewarm_waiting(prewarm, "the daemon is stopping", true).await;
        }
    }
}
