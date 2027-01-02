//! Next-message targets, native continuation bindings, and intact portable deltas.
use super::*;
use anyhow::ensure;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Held calls remembered at once (`note_catastrophic_call`).
const CATASTROPHIC_CALLS_KEPT: usize = 64;

/// Total bytes of unanswered-turn attachments one switch handoff carries:
/// the same bound as one uploaded file.
const CARRIED_ATTACHMENTS_MAX_BYTES: u64 = 50 * 1024 * 1024;

fn is_attachment_part(part: &ContentPart) -> bool {
    matches!(part, ContentPart::Image { .. } | ContentPart::Media { .. } | ContentPart::Audio { .. } | ContentPart::Attachment { .. })
}

/// Identities one attachment can be recognised by, so a retry that already
/// carries it (the same upload, the same image bytes, or a re-upload with
/// the same name, type and size) is never sent twice.
fn attachment_keys(part: &ContentPart) -> Vec<String> {
    match part {
        ContentPart::Attachment { asset_id, name, media_type, size, .. } => {
            vec![format!("asset:{asset_id}"), format!("file:{name}\0{media_type}\0{size}")]
        }
        ContentPart::Image { data, .. } => {
            vec![format!("bytes:{}", Sha256::digest(data.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>())]
        }
        ContentPart::Audio { data, .. } => {
            vec![format!("bytes:{}", Sha256::digest(data.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>())]
        }
        ContentPart::Media { media } => vec![format!("media:{}", media.hash)],
        _ => Vec::new(),
    }
}

fn attachment_size(part: &ContentPart) -> u64 {
    match part {
        ContentPart::Attachment { size, .. } => *size,
        ContentPart::Media { media } => media.size,
        ContentPart::Image { data, .. } | ContentPart::Audio { data, .. } => (data.len() as u64).saturating_mul(3) / 4,
        _ => 0,
    }
}

/// How a notice names one attachment. Stored images keep no file name, so
/// they are named by kind.
fn attachment_label(part: &ContentPart) -> String {
    match part {
        ContentPart::Attachment { name, .. } => name.clone(),
        ContentPart::Audio { name: Some(name), .. } => name.clone(),
        ContentPart::Audio { .. } => "A recording from an unanswered message".into(),
        ContentPart::Image { .. } | ContentPart::Media { .. } => "An image from an unanswered message".into(),
        _ => "An attachment from an unanswered message".into(),
    }
}

#[derive(Serialize, Deserialize)]
struct Binding {
    session_id: Option<String>,
    /// Account native storage/config identity, including profile environment.
    environment_fingerprint: String,
    through: EventSeq,
}

/// A send stopped at revalidation because its next-turn target is no longer
/// usable (#496): the provider was disabled, the account was deleted, signed
/// out or disconnected, or the effort is no longer offered. Typed so a queued
/// message held by it stays queued with guidance, and a direct send with a
/// pending pick queues instead of sending to a dead target. A model the
/// catalog no longer lists is not refused here: custom model ids are a
/// supported pick, so an unlisted id cannot be told from a removed one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TargetUnavailable {
    pub reason: String,
}

impl TargetUnavailable {
    /// The explanation shown wherever the message waits.
    pub fn guidance(&self) -> String {
        format!(
            "{}. Check the connection or pick another model or account. This message stays queued and sends nothing until then.",
            self.reason.trim_end_matches('.')
        )
    }
}

impl std::fmt::Display for TargetUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.guidance())
    }
}

impl std::error::Error for TargetUnavailable {}

/// The selection a thread was last admitted with, and the model and effort its
/// row held for it. A provider may rewrite the row's model to its canonical id
/// (Claude Code runs `opus` as `claude-opus-5-5`), so a target compared with
/// the row alone mistakes every alias for a model switch.
#[derive(Serialize, Deserialize)]
struct AdmittedTarget {
    selected: SessionTarget,
    model: Option<String>,
    effort: Option<String>,
}

/// Two provider instances represent distinct agents when their kinds differ, or when both are ACP agents with different instances.
pub(super) fn different_harness(a: &ProviderInstance, b: &ProviderInstance) -> bool {
    a.kind != b.kind || (a.kind == ProviderKind::Acp && a.instance != b.instance)
}

impl Orchestrator {
    pub(super) async fn session_admission(&self, thread_id: ThreadId) -> Arc<Mutex<()>> {
        self.inner.session_admission.lock().await.entry(thread_id).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    }

    pub(super) fn compatible_native_session(&self, thread: &Thread, provider: &ProviderInstance) -> Result<Option<String>> {
        let mut receiving = thread.clone();
        receiving.provider = provider.clone();
        // Accounts that share the harness's conversation store resume the thread's own session.
        if provider.kind == thread.provider.kind && provider.instance != thread.provider.instance && self.shares_history(thread, provider) {
            return Ok(thread.provider_session_id.clone());
        }
        let expected = self.environment_fingerprint(&receiving)?;
        let binding =
            self.inner.store.meta_get(&Self::binding_key(&receiving))?.map(|saved| serde_json::from_str::<Binding>(&saved)).transpose()?;
        if provider == &thread.provider {
            let live_owner = self.inner.store.meta_get(&format!("live_owner:{}", thread.id))?;
            let live_fingerprint = if live_owner.as_deref() == Some(serde_json::to_string(provider)?.as_str()) {
                self.inner.store.meta_get(&format!("live_fingerprint:{}", thread.id))?
            } else {
                None
            };
            let admitted = live_fingerprint.as_deref().or(binding.as_ref().map(|binding| binding.environment_fingerprint.as_str()));
            // Legacy default threads retain their native id when no binding
            // metadata exists yet. Once recorded, compatibility is mandatory.
            if admitted.is_none_or(|fingerprint| fingerprint == expected) {
                return Ok(thread.provider_session_id.clone());
            }
            return Ok(None);
        }
        Ok(binding.filter(|binding| binding.environment_fingerprint == expected).and_then(|binding| binding.session_id))
    }

    /// Whether harness permission requests on this thread are allowed without
    /// asking: it is in Full access, or the user chose Full access for this
    /// harness and the change waits for the running turn to finish.
    /// Record a shell call a harness held for confirmation (#746, `koko_drivers::catastrophic::NOTICE_KEY`), so
    /// its permission request is not answered by Full access.
    pub(super) fn note_catastrophic_call(&self, data: Option<&serde_json::Value>) {
        let Some(entry) = data.and_then(|data| data.get(koko_drivers::catastrophic::NOTICE_KEY)) else { return };
        let (Some(id), Some(target)) = (entry["tool_call_id"].as_str(), entry["target"].as_str()) else { return };
        let mut calls = self.inner.catastrophic_calls.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // A held call whose permission request never came (the person stopped the turn) must not pile up.
        if calls.len() >= CATASTROPHIC_CALLS_KEPT {
            calls.clear();
        }
        calls.insert(id.to_string(), target.to_string());
    }

    /// The catastrophic target of a permission request (#746): the one its harness reported for this call, else the
    /// one its shell command resolves to from the thread's folder. `None` for anything else.
    pub(super) fn catastrophic_target(&self, thread: &Thread, tool_call_id: Option<&str>, input: &serde_json::Value) -> Option<String> {
        if let Some(id) = tool_call_id
            && let Some(target) = self.inner.catastrophic_calls.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(id)
        {
            return Some(target);
        }
        let command = match input.get("command")? {
            serde_json::Value::String(command) => command.clone(),
            // An argument vector (`["bash", "-lc", "rm -rf ~"]`): quoted back into one line.
            serde_json::Value::Array(parts) => parts
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(
                    |part| if part.contains(char::is_whitespace) { format!("'{}'", part.replace('\'', "'\\''")) } else { part.to_string() },
                )
                .collect::<Vec<_>>()
                .join(" "),
            _ => return None,
        };
        let scope = koko_drivers::catastrophic::DeleteScope {
            cwd: thread.cwd.clone(),
            home: Some(crate::usage::user_home().to_string_lossy().into_owned()),
            workspace: Some(thread.cwd.clone()),
        };
        koko_drivers::catastrophic::catastrophic_delete(&command, &scope)
    }

    pub(super) fn allows_without_asking(&self, thread: &Thread) -> Result<bool> {
        Ok(thread.permission_mode == PermissionMode::FullAccess
            || self.pending_permission_for(thread, &thread.provider)? == Some(PermissionMode::FullAccess))
    }

    /// The interaction mode one turn runs in (#111): the mode pinned when
    /// the turn started (a per-turn override, or the thread's mode then), so
    /// changing the thread's mode mid-turn steers the next turn only. Turns
    /// with nothing pinned (recorded before modes, or a fixture) follow the
    /// thread's current mode.
    pub(super) fn turn_interaction_mode(&self, turn_id: TurnId, thread: &Thread) -> InteractionMode {
        match self.inner.store.meta_get(&format!("turn_interaction:{turn_id}")) {
            Ok(Some(saved)) if !saved.is_empty() => InteractionMode::from_stored(Some(&saved)),
            _ => thread.interaction_mode,
        }
    }

    pub(super) fn pending_permission_for(&self, thread: &Thread, provider: &ProviderInstance) -> Result<Option<PermissionMode>> {
        let owner = self
            .inner
            .store
            .meta_get(&format!("pending_permission_target:{}", thread.id))?
            .filter(|saved| !saved.is_empty())
            .map(|saved| serde_json::from_str::<ProviderInstance>(&saved))
            .transpose()?;
        if owner.as_ref().is_some_and(|owner| owner != provider) {
            return Ok(None);
        }
        self.inner
            .store
            .meta_get(&format!("pending_permission:{}", thread.id))?
            .filter(|saved| !saved.is_empty())
            .map(|saved| serde_json::from_str(&saved).map_err(Into::into))
            .transpose()
    }

    /// Clears a pending permission change stored for `provider` on `thread`, if any.
    fn clear_pending_permission_for(&self, thread: &Thread, provider: &ProviderInstance) -> Result<()> {
        if self.pending_permission_for(thread, provider)?.is_some() {
            self.inner.store.meta_set_many(&[
                (&format!("pending_permission:{}", thread.id), ""),
                (&format!("pending_permission_target:{}", thread.id), ""),
            ])?;
        }
        Ok(())
    }

    pub(super) fn stored_target(&self, thread: &Thread) -> Result<Option<SessionTarget>> {
        self.inner
            .store
            .meta_get(&format!("target:{}", thread.id))?
            .filter(|s| !s.is_empty())
            .map(|s| serde_json::from_str(&s).map_err(Into::into))
            .transpose()
    }

    /// Whether a manually chosen next-turn target is stored for `thread` and
    /// differs from what it runs now (#496).
    pub(super) fn has_pending_next_turn(&self, thread: &Thread) -> Result<bool> {
        let Some(stored) = self.stored_target(thread)? else { return Ok(false) };
        // The stored instance may be a placeholder while the account follows
        // defaults; the resolved target is what the next send would use.
        let resolved = self.thread_target(thread.id).map(|state| state.target).unwrap_or(stored);
        self.target_differs(thread, &resolved)
    }

    /// Fill `next_turn_target` on listed rows (#496): the stored manual pick,
    /// only while it differs from what the thread runs. Rows with no stored
    /// pick cost one meta read; a pick whose account no longer resolves
    /// still shows as chosen, so the list never hides a pending choice.
    pub fn fill_next_turn_targets(&self, threads: &mut [Thread]) {
        for thread in threads.iter_mut() {
            thread.next_turn_target = self.pending_next_turn_target(thread);
        }
    }

    fn pending_next_turn_target(&self, thread: &Thread) -> Option<SessionTarget> {
        let stored = self.stored_target(thread).ok().flatten()?;
        match self.thread_target(thread.id) {
            Ok(state) => state.pending_next_turn.then_some(state.target),
            Err(_) => self.target_differs(thread, &stored).unwrap_or(false).then_some(stored),
        }
    }

    /// Revalidate a send's target at send time (#496): a provider disabled,
    /// an account deleted, signed out or disconnected, or an effort the
    /// catalog no longer offers since the pick refuses here, before anything
    /// is admitted, so the thread keeps its current model.
    pub(super) async fn revalidate_target(&self, thread: &Thread, target: &SessionTarget) -> Result<(), TargetUnavailable> {
        if let Some(reason) = self.unavailable_reason(&target.provider) {
            return Err(TargetUnavailable { reason });
        }
        self.validate_provider_selection(thread.project_id, &target.provider, target.model.as_deref(), target.effort.as_deref())
            .await
            .map_err(|error| TargetUnavailable { reason: error.to_string() })
    }

    /// Whether a send may proceed on `target`. A provider the person
    /// disabled, or an account they removed or signed out, refuses even
    /// when it is what the thread already runs (#720): withdrawing it is
    /// the instruction. Anything else the thread already runs is never
    /// refused here (a held borrowed login keeps working while its lender
    /// is offline, for one); only a target that differs from the running
    /// one is revalidated (#496).
    pub(super) async fn send_target_usable(&self, thread: &Thread, target: &SessionTarget) -> Result<(), TargetUnavailable> {
        if let Some(reason) = self.revoked_reason(&target.provider) {
            return Err(TargetUnavailable { reason });
        }
        if !self.target_differs(thread, target).unwrap_or(true) {
            return Ok(());
        }
        self.revalidate_target(thread, target).await
    }

    /// Why `provider` may not be used because the person withdrew it
    /// (#720): its provider is disabled, the account is gone, or it was
    /// signed out here. A borrowed login whose lender is offline is not
    /// withdrawn, so it is not named here.
    pub(super) fn revoked_reason(&self, provider: &ProviderInstance) -> Option<String> {
        let settings = self.inner.settings.get();
        if settings.disabled_providers.contains(&provider.kind) {
            return Some(format!("{} is disabled on this machine. Enable it in Settings › Agent providers.", provider.kind.display_name()));
        }
        if provider.instance != "default"
            && settings.providers.get(&provider.kind).is_none_or(|settings| !settings.accounts.contains_key(&provider.instance))
        {
            return Some(format!("This {} account isn't set up on this machine.", provider.kind.display_name()));
        }
        if self.ensure_account_signed_in(provider).is_err() {
            return Some(format!("{} is signed out on this machine.", self.account_label(provider)));
        }
        None
    }

    fn provider_revoked_key(kind: ProviderKind) -> String {
        format!("provider_revoked:{kind}")
    }

    fn account_revoked_key(provider: &ProviderInstance) -> String {
        format!("account_revoked:{}:{}", provider.kind, provider.instance)
    }

    fn revocation_generation(&self, key: &str) -> u64 {
        self.inner.store.meta_get(key).ok().flatten().and_then(|saved| saved.parse().ok()).unwrap_or(0)
    }

    /// The revocation generations a send on `provider` is admitted under
    /// (#720): its provider's and its account's. A queued message or a
    /// turn stamped with older generations was created before the person
    /// withdrew the provider or account, and stays refused even if it is
    /// enabled or signed in again moments later. A fresh send stamps the
    /// current generations and works.
    pub(super) fn revocation_stamp(&self, provider: &ProviderInstance) -> (u64, u64) {
        (
            self.revocation_generation(&Self::provider_revoked_key(provider.kind)),
            self.revocation_generation(&Self::account_revoked_key(provider)),
        )
    }

    /// Every revocation generation now, by meta key: a send captures this
    /// as it arrives, so a disable and re-enable while it is being
    /// admitted still counts as a revocation for that send.
    pub(super) fn revocation_snapshot(&self) -> HashMap<String, u64> {
        let mut snapshot = HashMap::new();
        for prefix in ["provider_revoked:", "account_revoked:"] {
            if let Ok(rows) = self.inner.store.meta_list_prefix(prefix) {
                for (key, saved) in rows {
                    if let Ok(generation) = saved.parse() {
                        snapshot.insert(key, generation);
                    }
                }
            }
        }
        snapshot
    }

    pub(super) fn stamp_from_snapshot(snapshot: &HashMap<String, u64>, provider: &ProviderInstance) -> (u64, u64) {
        (
            snapshot.get(&Self::provider_revoked_key(provider.kind)).copied().unwrap_or(0),
            snapshot.get(&Self::account_revoked_key(provider)).copied().unwrap_or(0),
        )
    }

    pub(super) fn encode_stamp(stamp: (u64, u64)) -> String {
        format!("{}:{}", stamp.0, stamp.1)
    }

    fn decode_stamp(saved: &str) -> Option<(u64, u64)> {
        let (provider, account) = saved.split_once(':')?;
        Some((provider.parse().ok()?, account.parse().ok()?))
    }

    /// Whether work stamped `stamp` for `provider` predates a revocation
    /// of that provider or account (#720).
    pub(super) fn stamp_revoked(&self, provider: &ProviderInstance, stamp: (u64, u64)) -> bool {
        let current = self.revocation_stamp(provider);
        stamp.0 < current.0 || stamp.1 < current.1
    }

    /// The refusal for a queued message created before its target was
    /// withdrawn (#720), or `None` when it may dispatch. A row queued
    /// before stamps existed reads as generation zero, so a revocation
    /// after the upgrade still holds it.
    pub(super) fn queued_stamp(&self, message_id: MessageId) -> Option<(u64, u64)> {
        self.inner.store.meta_get(&format!("queue_revoked:{message_id}")).ok().flatten().and_then(|saved| Self::decode_stamp(&saved))
    }

    pub(super) fn queued_revoked(&self, message_id: MessageId, target: &SessionTarget) -> Option<TargetUnavailable> {
        let stamp = self.queued_stamp(message_id).unwrap_or((0, 0));
        self.stamp_revoked(&target.provider, stamp).then(|| TargetUnavailable {
            reason: format!(
                "{} was turned off, removed, or signed out after this message was queued, so it was not sent",
                self.account_label(&target.provider)
            ),
        })
    }

    /// The person explicitly released queued work after a revocation:
    /// resuming the queue, editing a row, or unpausing it is a fresh
    /// decision to send, so those rows stamp the current generations
    /// (#720). A row whose target is still withdrawn keeps its old stamp
    /// and stays refused. Automatic dispatch never restamps.
    pub(super) fn restamp_queued(&self, thread_id: ThreadId, message_id: Option<MessageId>) {
        let Ok(queued) = self.inner.store.queue_list(Some(thread_id)) else { return };
        for row in queued.iter().filter(|row| message_id.is_none_or(|id| id == row.id)) {
            let target = self
                .inner
                .store
                .meta_get(&format!("queue_target:{}", row.id))
                .ok()
                .flatten()
                .and_then(|saved| serde_json::from_str::<SessionTarget>(&saved).ok())
                .or_else(|| self.thread_target(thread_id).map(|state| state.target).ok());
            if let Some(target) = target
                && self.revoked_reason(&target.provider).is_none()
            {
                let stamp = Self::encode_stamp(self.revocation_stamp(&target.provider));
                if let Err(error) = self.inner.store.meta_set(&format!("queue_revoked:{}", row.id), &stamp) {
                    tracing::warn!(%thread_id, %error, "could not restamp a released queued message");
                }
            }
        }
    }

    /// Why a turn about to write its request must not (#720): the provider
    /// or account is withdrawn now, or was withdrawn and restored after
    /// the turn was admitted. Checked immediately before the request is
    /// written, so a revocation during session startup still stops it.
    pub(super) fn turn_revoked(&self, thread: &Thread, turn_id: TurnId) -> Option<String> {
        if let Some(reason) = self.revoked_reason(&thread.provider) {
            return Some(reason);
        }
        let stamp =
            self.inner.store.meta_get(&format!("turn_revoked:{turn_id}")).ok().flatten().and_then(|saved| Self::decode_stamp(&saved))?;
        self.stamp_revoked(&thread.provider, stamp).then(|| {
            format!(
                "{} was turned off, removed, or signed out after this turn started, so it was not sent. Send a new message to continue.",
                self.account_label(&thread.provider)
            )
        })
    }

    /// The person disabled a provider (#720): queued work and retries
    /// created before now stay refused after a re-enable, and running
    /// turns on it are interrupted like a user stop.
    pub async fn revoke_provider(&self, kind: ProviderKind, cause: &str) {
        self.revoke(&Self::provider_revoked_key(kind), |provider| provider.kind == kind, cause).await;
    }

    /// The person removed or signed out one account (#720): the same
    /// revocation as [`Self::revoke_provider`], for that account only.
    /// Other accounts of the provider are untouched.
    pub async fn revoke_account(&self, provider: &ProviderInstance, cause: &str) {
        let provider = provider.clone();
        self.revoke(&Self::account_revoked_key(&provider), |candidate| candidate == &provider, cause).await;
    }

    async fn revoke(&self, key: &str, matches: impl Fn(&ProviderInstance) -> bool, cause: &str) {
        // The generation moves first, under the command gate that queueing
        // and turn admission also take, so nothing stamped from here on
        // can predate the revocation.
        {
            let _command = match self.inner.commands.lock() {
                Ok(command) => command,
                Err(poisoned) => poisoned.into_inner(),
            };
            let next = self.revocation_generation(key) + 1;
            if let Err(error) = self.inner.store.meta_set(key, &next.to_string()) {
                tracing::warn!(%error, "could not record an account revocation");
            }
        }
        // Waits to continue on the withdrawn account end now, so a
        // re-enable does not resume them either.
        if let Ok(rows) = self.inner.store.meta_list_prefix("account_wait:") {
            for (wait_key, saved) in rows {
                let Some(thread_id) = wait_key.strip_prefix("account_wait:").and_then(|id| id.parse::<ThreadId>().ok()) else {
                    continue;
                };
                if serde_json::from_str::<super::account_switch::PendingWait>(&saved).is_ok_and(|wait| matches(&wait.account))
                    && let Err(error) = self.cancel_account_wait(thread_id, "Stopped waiting: the account was turned off.")
                {
                    tracing::warn!(%thread_id, %error, "could not cancel a wait on a withdrawn account");
                }
            }
        }
        // Every thread with work on it: a running turn, a turn between
        // sessions waiting to be sent again, or background work in a live
        // or retained session.
        let mut threads: Vec<ThreadId> = Vec::new();
        let mut note = |thread_id: ThreadId| {
            if !threads.contains(&thread_id) {
                threads.push(thread_id);
            }
        };
        if let Ok(running) = self.inner.store.threads_running() {
            for thread in running.iter().filter(|thread| matches(&thread.provider)) {
                note(thread.id);
            }
        }
        let sessions: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        for (thread_id, live) in sessions {
            let owner = self
                .inner
                .store
                .meta_get(&format!("live_owner:{thread_id}"))
                .ok()
                .flatten()
                .and_then(|saved| serde_json::from_str::<ProviderInstance>(&saved).ok());
            let owned = owner.as_ref().is_some_and(&matches)
                || self.inner.store.thread_get(thread_id).ok().flatten().is_some_and(|thread| matches(&thread.provider));
            if owned && (live.turn.lock().await.is_some() || live.tasks.lock().await.values().any(|task| task.status.is_active())) {
                note(thread_id);
            }
        }
        for thread_id in self.inner.resends.thread_ids() {
            if self.inner.store.thread_get(thread_id).ok().flatten().is_some_and(|thread| matches(&thread.provider)) {
                note(thread_id);
            }
        }
        // Retained background work on the withdrawn account ends; retained
        // work on another account of the same thread keeps running.
        let retained_keys: Vec<_> =
            self.inner.retained_sessions.lock().await.iter().filter(|(_, (owner, _))| matches(owner)).map(|(key, _)| key.clone()).collect();
        for (thread_id, identity) in retained_keys {
            let removed = { self.inner.retained_sessions.lock().await.remove(&(thread_id, identity)) };
            if let Some((_, live)) = removed {
                self.interrupt_runtime_tasks(thread_id, &live, "The account was turned off.").await;
                live.mark_released();
                self.revoke_native_session(&live);
                if let Err(error) = live.session.close().await {
                    tracing::warn!(%thread_id, %error, "a retained session on a withdrawn account did not close cleanly");
                }
            }
        }
        futures::future::join_all(threads.into_iter().map(|thread_id| async move {
            if let Err(error) = self.interrupt_turn(thread_id, cause).await {
                tracing::debug!(%thread_id, %error, "a turn on a withdrawn account had nothing left to stop");
            }
        }))
        .await;
        self.inner.queue_wakeup.notify_one();
    }

    /// Identity of the armed harness switch on `thread` (#218): present only
    /// while a stored target names another harness on an ordinary thread.
    /// Minted when the switch is armed (`set_thread_target`); an arm stored
    /// before identities existed is minted once here so closing that thread
    /// can still lapse it. A same-harness pending pick (#496) has none and
    /// survives closing, as before.
    pub(super) fn armed_switch_id(&self, thread: &Thread, stored: Option<&SessionTarget>) -> Option<String> {
        let stored = stored?;
        if thread.coordinator_project_id.is_some() || !different_harness(&stored.provider, &thread.provider) {
            return None;
        }
        let key = format!("armed_switch:{}", thread.id);
        let existing = |this: &Self| this.inner.store.meta_get(&key).ok().flatten().filter(|saved| !saved.is_empty());
        if let Some(id) = existing(self) {
            return Some(id);
        }
        // Serialize the one-time mint; a contended read reports no identity
        // rather than minting a second one a close signal would miss.
        let Ok(_command) = self.inner.commands.try_lock() else { return None };
        if let Some(id) = existing(self) {
            return Some(id);
        }
        let id = Uuid::now_v7().to_string();
        self.inner.store.meta_set(&key, &id).ok()?;
        Some(id)
    }

    /// The send that used the pending pick consumes it exactly once (#496):
    /// clear the stored record when it is still the selection this send
    /// admitted. A newer pick made while this message waited (a different
    /// model, effort, harness, or pinned account) is left for its own send.
    /// The account pin stays: it is also what keeps a thread on its account
    /// before a native session binds, and with no stored target it no longer
    /// reads as pending.
    pub(super) fn consume_pending_target(&self, thread_id: ThreadId, selected: &SessionTarget) -> Result<()> {
        let Some(thread) = self.inner.store.thread_get(thread_id)? else { return Ok(()) };
        let Some(stored) = self.stored_target(&thread)? else { return Ok(()) };
        let override_id = self.inner.store.meta_get(&format!("account_override:{thread_id}"))?.filter(|s| !s.is_empty());
        let same_pick = stored.provider.kind == selected.provider.kind
            && stored.model == selected.model
            && stored.effort == selected.effort
            && (stored.provider.instance == selected.provider.instance || override_id.is_none());
        if same_pick {
            self.inner.store.meta_set_many(&[(&format!("target:{thread_id}"), ""), (&format!("armed_switch:{thread_id}"), "")])?;
        }
        Ok(())
    }

    pub fn thread_target(&self, thread_id: ThreadId) -> Result<methods::ThreadTargetState> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        let stored = self.stored_target(&thread)?;
        // A Pal's chosen model decides what its conversations run next.
        let pal = self.pal_target(thread.id).and_then(Result::ok);
        let has_stored = stored.is_some() || pal.is_some();
        // The account the Pal names, when it names one.
        let pal_account = pal.as_ref().map(|pal| pal.provider.instance.clone()).filter(|instance| instance != "default");
        let override_id = self.inner.store.meta_get(&format!("account_override:{}", thread.id))?.filter(|s| !s.is_empty());
        // Only a person's own pick can be pending or canceled: a Pal's model is its setting.
        let picked = if pal.is_none() { stored.clone() } else { None };
        let mut target = pal.or(stored).unwrap_or(SessionTarget {
            provider: thread.provider.clone(),
            model: thread.model.clone(),
            effort: thread.effort.clone(),
        });
        let settings = self.inner.settings.get();
        let provider = settings.providers.get(&target.provider.kind).cloned().unwrap_or_default();
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("Project not found."))?;
        let chosen = pal_account.or_else(|| override_id.clone()).or_else(|| Self::account_it_ran_on(&thread, &target.provider, &provider));
        let chosen = if target.provider.kind == ProviderKind::Acp && chosen.is_none() && target.provider.instance != "default" {
            Some(target.provider.instance.clone())
        } else {
            chosen
        };
        target.provider.instance = crate::provider_accounts::resolve(&provider, Some(&project.path), chosen.as_deref());
        // A stored pick that differs from what the thread runs is the pending
        // next-turn choice (#496). An account that only follows defaults, or a
        // pick the thread already runs (aliases included), is not pending: the
        // pick must differ both as chosen and once its account is resolved.
        let pending_next_turn =
            picked.is_some_and(|picked| [&picked, &target].into_iter().all(|pick| self.target_differs(&thread, pick).unwrap_or(false)));
        let armed_switch_id = if has_stored { self.armed_switch_id(&thread, Some(&target)) } else { None };
        // An account that is not on this machine is reported, not an error: the thread offers another.
        let account_unavailable = self.unavailable_reason(&target.provider).is_some();
        if account_unavailable {
            let suggested_account = self.cached_replacement(&target.provider);
            return Ok(methods::ThreadTargetState {
                native_session_id: None,
                account_override: override_id.is_some(),
                effective_permission_mode: thread.permission_mode,
                pending_permission_mode: self.pending_permission_for(&thread, &target.provider)?,
                quota_limited: self.thread_quota_limited(&thread)?,
                account_unavailable,
                suggested_account,
                waiting_until: None,
                waiting_account: None,
                pending_next_turn,
                armed_switch_id,
                target,
            });
        }
        crate::provider_accounts::environment(&provider, target.provider.kind, &target.provider.instance)?;
        let pending_permission_mode = self.pending_permission_for(&thread, &target.provider)?;
        let native_session_id = self.compatible_native_session(&thread, &target.provider)?;
        let quota_limited = self.thread_quota_limited(&thread)?;
        let wait = self.pending_wait(thread.id)?;
        let suggested_account = if quota_limited { self.cached_suggestion(&thread)? } else { None };
        Ok(methods::ThreadTargetState {
            target,
            pending_next_turn,
            armed_switch_id,
            native_session_id,
            account_override: override_id.is_some(),
            effective_permission_mode: thread.permission_mode,
            pending_permission_mode,
            quota_limited,
            account_unavailable,
            suggested_account,
            waiting_until: wait.as_ref().map(|wait| wait.until),
            waiting_account: wait.map(|wait| wait.account),
        })
    }

    /// The account a thread that already ran keeps when nothing pins it: the one its native session belongs
    /// to, while that account is still here. A changed default (or project choice) is for new threads; one
    /// that already ran stays on its account and keeps its session (#21). Removing the account lets it follow.
    pub(super) fn account_it_ran_on(thread: &Thread, target: &ProviderInstance, settings: &ProviderSettings) -> Option<String> {
        let ran = thread.provider_session_id.is_some() && !different_harness(&thread.provider, target);
        let here = thread.provider.instance == "default" || settings.accounts.contains_key(&thread.provider.instance);
        (ran && here).then(|| thread.provider.instance.clone())
    }

    pub(super) fn thread_quota_limited(&self, thread: &Thread) -> Result<bool> {
        if !matches!(thread.status, ThreadStatus::Failed | ThreadStatus::Idle) {
            return Ok(false);
        }
        Ok(quota_limited_turn(thread.status, &self.inner.store.latest_turn_quota_events(thread.id)?, Utc::now().timestamp()))
    }

    pub async fn set_thread_target(&self, params: methods::ThreadTargetParams) -> Result<methods::ThreadTargetState> {
        // Admit selections before async discovery: a slow earlier validation
        // cannot persist after a later human selection or race send admission.
        let admission = self.session_admission(params.thread_id).await;
        let _admission = admission.lock().await;
        self.ensure_not_subagent(params.thread_id)?;
        self.ensure_not_inbound(params.thread_id)?;
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        // An archived thread is read-only: its agent, model and effort stay
        // as they were until it is unarchived. Picking exactly what it runs
        // is not a change, it only cancels an armed switch, so that stays.
        let runs_pick =
            |row: &Thread| params.target.provider == row.provider && params.target.model == row.model && params.target.effort == row.effort;
        ensure!(
            thread.status != ThreadStatus::Archived || runs_pick(&thread),
            "Unarchive this conversation before changing its agent or model."
        );
        self.validate_provider_selection(
            thread.project_id,
            &params.target.provider,
            params.target.model.as_deref(),
            params.target.effort.as_deref(),
        )
        .await?;
        let outgoing = self.resolved_provider(&thread)?;
        // An empty ordinary thread switches immediately in place, with no
        // record (#218): the authoritative row takes the new harness, model
        // and effort now, atomically with the stored target. A thread with a
        // conversation only arms the switch; its next send executes it, and
        // picking the current harness again cancels the arm untouched.
        // A mode the new harness cannot take keeps the switch armed instead,
        // so the person can change the mode before sending.
        let immediate = thread.coordinator_project_id.is_none()
            && !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
            && thread.provider_session_id.is_none()
            && !self.thread_has_conversation(thread.id)?
            && self.validate_mode(&params.target.provider, None, thread.permission_mode).is_ok();
        {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            // Re-read under the command lock: the thread may have been
            // archived while the pick was validated.
            let current = self.inner.store.thread_get(thread.id)?.ok_or_else(|| anyhow!("Thread not found."))?;
            let archived_cancel = current.status == ThreadStatus::Archived && runs_pick(&current);
            ensure!(
                current.status != ThreadStatus::Archived || archived_cancel,
                "Unarchive this conversation before changing its agent or model."
            );
            if immediate && !archived_cancel {
                let mut switched = thread.clone();
                switched.provider = params.target.provider.clone();
                switched.model = params.target.model.clone();
                switched.effort = params.target.effort.clone();
                switched.provider_session_id = None;
                let switched = self.update_thread(switched)?;
                self.record_admitted(&switched, &params.target)?;
            }
            let target_key = format!("target:{}", thread.id);
            let override_key = format!("account_override:{}", thread.id);
            let prepared_key = format!("switch_handoff:{}", thread.id);
            let armed_key = format!("armed_switch:{}", thread.id);
            // Picking exactly what the thread already runs cancels an armed
            // switch and leaves everything untouched (#218): no stored target,
            // no pinned account, no prepared handoff.
            let cancels = archived_cancel || (!immediate && runs_pick(&thread));
            if cancels {
                self.inner.store.meta_set_many(&[(&target_key, ""), (&override_key, ""), (&prepared_key, ""), (&armed_key, "")])?;
            } else {
                let target_json = serde_json::to_string(&params.target)?;
                // Arming another harness mints a fresh identity (#218): a
                // close signal for an earlier arm can never cancel this pick,
                // and a same-harness pick carries no identity to lapse.
                let armed_id = if !immediate
                    && thread.coordinator_project_id.is_none()
                    && different_harness(&params.target.provider, &thread.provider)
                {
                    Uuid::now_v7().to_string()
                } else {
                    String::new()
                };
                let override_value = if params.target.provider.kind != ProviderKind::Acp && params.inherit_account {
                    ""
                } else {
                    &params.target.provider.instance
                };
                self.inner.store.meta_set_many(&[
                    (&target_key, &target_json),
                    (&override_key, override_value),
                    // A new pick supersedes any handoff prepared for the old arm.
                    (&prepared_key, ""),
                    (&armed_key, &armed_id),
                ])?;
            }
        }
        let receiving = self.resolved_provider(&thread)?;
        self.record_unavailable_switch(thread.id, &outgoing, &receiving)?;
        // Picking another model or account can release a message queued
        // behind a dead pending target (#496); let the queue worker retry.
        self.inner.queue_wakeup.notify_one();
        self.thread_target(thread.id)
    }

    /// `threads.target.lapse_armed` (#218): the client closed the thread
    /// without sending, so the armed harness switch it saw lapses and
    /// everything is left untouched, exactly like Cancel. Conditional on
    /// the arm's identity under the admission gate: a newer pick (another
    /// harness, model or account), a same-harness pending pick (#496), a
    /// queued follow-up's own target, and a switch a send already executed
    /// are all left alone, and a repeated close signal is a no-op.
    pub async fn lapse_armed_switch(&self, params: methods::ThreadTargetLapseParams) -> Result<methods::ThreadTargetState> {
        let admission = self.session_admission(params.thread_id).await;
        let _admission = admission.lock().await;
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        let stored = self.stored_target(&thread)?;
        if self.armed_switch_id(&thread, stored.as_ref()).as_deref() == Some(params.armed_switch_id.as_str()) {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            // Re-read under the command lock: the identity above was read
            // before it, and a pick landing between the two must survive.
            let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
            let stored = self.stored_target(&thread)?;
            let current = self.inner.store.meta_get(&format!("armed_switch:{}", thread.id))?.filter(|saved| !saved.is_empty());
            if thread.coordinator_project_id.is_none()
                && stored.is_some_and(|target| different_harness(&target.provider, &thread.provider))
                && current.as_deref() == Some(params.armed_switch_id.as_str())
            {
                self.inner.store.meta_set_many(&[
                    (&format!("target:{}", thread.id), ""),
                    (&format!("account_override:{}", thread.id), ""),
                    (&format!("switch_handoff:{}", thread.id), ""),
                    (&format!("armed_switch:{}", thread.id), ""),
                ])?;
            }
        }
        self.thread_target(params.thread_id)
    }

    pub(super) fn account_environment(&self, thread: &Thread) -> Result<std::collections::BTreeMap<String, String>> {
        let settings = self.inner.settings.get();
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("Project not found."))?;
        let mut provider = settings.providers.get(&thread.provider.kind).cloned().unwrap_or_default();
        crate::provider_assets::prepare(&provider, thread.provider.kind)?;
        if thread.provider.kind == ProviderKind::Omp
            && let Some(profile) = provider.project_profiles.get(&project.path).cloned()
        {
            provider.env.insert("OMP_PROFILE".into(), profile);
        }
        crate::provider_accounts::environment(&provider, thread.provider.kind, &thread.provider.instance)
    }

    pub(super) async fn native_runtime_task(&self, live: &LiveSession, task: &RuntimeTask) -> RuntimeTask {
        let mut native = task.clone();
        let aliases = live.task_aliases.lock().await;
        if let Some(raw) = aliases.iter().find_map(|(raw, public)| (public == &task.id).then_some(raw.clone())) {
            native.id = raw;
        }
        if let Some(parent) = native.parent_id.as_mut()
            && let Some(raw) = aliases.iter().find_map(|(raw, public)| (public == parent).then_some(raw.clone()))
        {
            *parent = raw;
        }
        native
    }

    pub(super) async fn task_session(&self, thread_id: ThreadId, task_id: &str) -> Result<Arc<LiveSession>> {
        let current = self.inner.sessions.lock().await.get(&thread_id).cloned();
        if let Some(live) = current
            && live.tasks.lock().await.contains_key(task_id)
        {
            return Ok(live);
        }
        let retained = self
            .inner
            .retained_sessions
            .lock()
            .await
            .iter()
            .filter(|((owner, _), _)| *owner == thread_id)
            .map(|(_, (_, live))| live.clone())
            .collect::<Vec<_>>();
        for live in retained {
            if live.tasks.lock().await.contains_key(task_id) {
                return Ok(live);
            }
        }
        Err(anyhow!("This task no longer has a live provider session."))
    }

    pub(super) async fn retire_or_close_session(&self, thread_id: ThreadId, live: Arc<LiveSession>, identity: String) -> Result<()> {
        if live.is_released() {
            // Already closed (a live target change that could not be undone): nothing to keep.
            let mut sessions = self.inner.sessions.lock().await;
            if sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                sessions.remove(&thread_id);
            }
            return Ok(());
        }
        // Background work of any kind (a dev server, a monitor, a subagent) keeps the outgoing process until it ends.
        let reusable = live.tasks.lock().await.values().any(|task| task.status.is_active() && task.backgrounded);
        if reusable {
            // Its quiet time (`close_quiet_retained_sessions`) counts from here.
            live.touch();
            let owner: ProviderInstance =
                self.inner.store.meta_get(&format!("live_owner:{thread_id}"))?.map(|s| serde_json::from_str(&s)).transpose()?.ok_or_else(
                    || anyhow!("The outgoing background session has no account identity. Stop its background work before switching."),
                )?;
            live.retained.store(true, Ordering::Relaxed);
            // Only this exact session leaves the map: a replacement a racing
            // start installed must not be evicted by this late retire.
            let mut sessions = self.inner.sessions.lock().await;
            if sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                sessions.remove(&thread_id);
            }
            drop(sessions);
            let identity = LiveSession::retained_identity(
                &identity,
                owner.kind,
                live.native_session_id.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_deref(),
            );
            self.inner.retained_sessions.lock().await.insert((thread_id, identity), (owner, live));
        } else {
            // Claim only this exact session and register the barrier under
            // the sessions lock, then close in the background: a close that
            // never finishes must not hang this pre-delivery step with the
            // session still installed, and the next spawn waits on the
            // barrier (bounded by `RELEASE_WAIT`) instead of starting a
            // second writer beside the hung process.
            let barrier = {
                let mut sessions = self.inner.sessions.lock().await;
                let barrier = self.begin_release(thread_id);
                if sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                    sessions.remove(&thread_id);
                }
                live.mark_released();
                self.revoke_native_session(&live);
                barrier
            };
            self.spawn_released_close(thread_id, vec![live], barrier, "outgoing session did not close cleanly", None);
        }
        Ok(())
    }

    pub(super) async fn close_retained_sessions(&self, thread_id: ThreadId) -> Result<()> {
        let owners = self.inner.retained_sessions.lock().await.keys().filter(|(owner, _)| *owner == thread_id).cloned().collect::<Vec<_>>();
        for owner in owners {
            let removed = { self.inner.retained_sessions.lock().await.remove(&owner) };
            if let Some((_, live)) = removed {
                self.interrupt_runtime_tasks(thread_id, &live, "The owning background session ended.").await;
                live.mark_released();
                self.revoke_native_session(&live);
                if let Err(error) = live.session.close().await {
                    tracing::warn!(%thread_id, %error, "retained session did not close cleanly");
                }
            }
        }
        Ok(())
    }

    pub(super) async fn handle_retained_event(&self, thread_id: ThreadId, live: &Arc<LiveSession>, mut event: DriverEvent) -> Result<()> {
        live.touch();
        if let DriverEvent::SubagentMessageDelivered { task_id, message_id } = &event {
            // Acknowledgements refer to the native id and original session, even
            // while that session is retained behind a different foreground owner.
            self.acknowledge_subagent_message(thread_id, live.session_instance_id, task_id, message_id)?;
            return Ok(());
        }
        let child_key = match &mut event {
            DriverEvent::TextDelta { origin, .. }
            | DriverEvent::ThinkingDelta { origin, .. }
            | DriverEvent::ThinkingCompleted { origin, .. }
            | DriverEvent::MessageCompleted { origin, .. }
            | DriverEvent::ImageReceived { origin, .. } => match origin {
                EventOrigin::Agent { task_id, .. } => Some(task_id),
                EventOrigin::Root => None,
            },
            DriverEvent::SubagentPrompt { task_id, .. } | DriverEvent::SubagentOnly { task_id, .. } => Some(task_id),
            _ => None,
        };
        if let Some(key) = child_key {
            let public = live.task_aliases.lock().await.get(key.as_str()).cloned().unwrap_or_else(|| key.clone());
            let owned = live.tasks.lock().await.values().find_map(|task| {
                (task.kind == RuntimeTaskKind::Agent
                    && (task.id == public
                        || task.provider_thread_id.as_deref() == Some(key.as_str())
                        || task.tool_call_id.as_deref() == Some(key.as_str())))
                .then(|| task.id.clone())
            });
            if let Some(owned) = owned {
                // The global child router may contain a reused raw native id
                // from the receiving session. Only this owner's public id is safe.
                *key = owned;
                self.subagent_take_event(thread_id, event)?;
            }
            return Ok(());
        }
        match event {
            DriverEvent::RuntimeTaskUpdated(update) => {
                self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Progress).await?;
            }
            DriverEvent::RuntimeTaskResumed(update) => {
                self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Resume).await?;
            }
            DriverEvent::RuntimeTaskCompleted(update) => {
                if let Some(task) = self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Complete).await? {
                    self.report_retained_agent(thread_id, &task);
                }
            }
            DriverEvent::AppToolRequest { request_id, .. } => {
                live.session.respond_app_tool(&request_id, Err("The foreground conversation switched accounts. This outgoing session may finish its existing background work, but cannot start another Koko operation.".into())).await?;
            }
            DriverEvent::PermissionRequest { request_id, .. } => {
                live.session
                    .respond_permission(
                        &request_id,
                        &ApprovalDecision::Deny {
                            reason: Some(
                                "The foreground conversation switched accounts. Background work cannot request new permission.".into(),
                            ),
                        },
                    )
                    .await?;
            }
            // The process owns its original native state; no outgoing root prose,
            // tool mutation, authentication report or completion affects the receiver.
            _ => {}
        }
        if !live.tasks.lock().await.values().any(|task| task.status.is_active()) {
            self.inner.retained_sessions.lock().await.retain(|_, (_, owner)| !Arc::ptr_eq(owner, live));
            live.mark_released();
            self.revoke_native_session(live);
            live.session.close().await?;
        }
        Ok(())
    }

    /// Whether the thread's account and `provider` (the same harness) read one conversation
    /// store, so the thread's native session resumes on either (`provider_assets`). Checked on
    /// disk: an account whose folder could not be linked keeps the portable handoff.
    pub(super) fn shares_history(&self, thread: &Thread, provider: &ProviderInstance) -> bool {
        if provider.kind != thread.provider.kind || !matches!(provider.kind, ProviderKind::ClaudeCode | ProviderKind::Codex) {
            return false;
        }
        let settings = self.inner.settings.get();
        let raw = settings.providers.get(&provider.kind).cloned().unwrap_or_default();
        if let Err(error) = crate::provider_assets::prepare(&raw, provider.kind) {
            tracing::debug!(%error, "could not prepare shared conversations");
        }
        let outgoing = crate::provider_assets::conversation_store(&raw, thread.provider.kind, &thread.provider.instance);
        outgoing.is_some() && outgoing == crate::provider_assets::conversation_store(&raw, provider.kind, &provider.instance)
    }

    pub(super) fn environment_fingerprint(&self, thread: &Thread) -> Result<String> {
        let bytes = Sha256::digest(serde_json::to_vec(&(&thread.cwd, self.account_environment(thread)?, self.login_binding_tag(thread)))?);
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    pub(super) fn session_identity(&self, thread: &Thread) -> Result<String> {
        self.session_identity_for(thread, thread.model.as_deref(), thread.effort.as_deref())
    }

    /// The identity `thread` would have with this model and effort.
    pub(super) fn session_identity_for(&self, thread: &Thread, model: Option<&str>, effort: Option<&str>) -> Result<String> {
        let mut input = serde_json::to_vec(&(
            thread.provider.clone(),
            model.map(str::to_string),
            effort.map(str::to_string),
            thread.permission_mode,
            self.environment_fingerprint(thread)?,
        ))?;
        // Apply tool-policy changes on the next turn, without changing ordinary session identities.
        if thread.coordinator_project_id.is_some() && super::lead::lead_restrictions_enforced(thread.provider.kind) {
            let allowed = self.inner.settings.get().coordinator_mcp_servers.get(&thread.provider.kind).cloned().unwrap_or_default();
            input.extend(serde_json::to_vec(&allowed)?);
        }
        // MCP gateway servers in scope (#201): a change starts a new session on the next turn. A thread
        // the gateway gives nothing keeps the identity it had.
        if let Some(digest) = self.inner.mcp_gateway.scope_digest(thread) {
            input.extend(format!("mcp-gateway:{digest}").into_bytes());
        }
        // A terminal sign-in that succeeded after this process started wrote credentials it may
        // never re-read: the count makes the next send retire it (background work keeps it
        // retained) and start a fresh process. Accounts with no terminal sign-in keep their
        // identity unchanged.
        let sign_ins = self.terminal_sign_ins(&thread.provider);
        if sign_ins > 0 {
            input.extend(format!("terminal-sign-in:{sign_ins}").into_bytes());
        }
        let bytes = Sha256::digest(input);
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    /// A terminal sign-in for `provider` exited successfully: processes started before it
    /// must not serve another turn, since they may never re-read the new credentials.
    pub fn note_terminal_sign_in(&self, provider: &ProviderInstance) {
        let mut sign_ins = self.inner.terminal_sign_ins.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *sign_ins.entry(provider.clone()).or_insert(0) += 1;
    }

    fn terminal_sign_ins(&self, provider: &ProviderInstance) -> u64 {
        self.inner.terminal_sign_ins.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(provider).copied().unwrap_or(0)
    }

    pub(super) fn binding_key(thread: &Thread) -> String {
        format!("native_binding:{}:{}:{}", thread.id, thread.provider.kind, thread.provider.instance)
    }

    /// `/clear`: no account's saved session of this thread is resumed again, and a later switch to any of
    /// them hands over only what follows now.
    pub(super) fn forget_native_bindings(&self, thread: &Thread) -> Result<()> {
        let prefix = format!("native_binding:{}:", thread.id);
        let mut rows = Vec::new();
        for (key, saved) in self.inner.store.meta_list_prefix(&prefix)? {
            let Ok(mut binding) = serde_json::from_str::<Binding>(&saved) else { continue };
            binding.session_id = None;
            binding.through = thread.last_seq;
            rows.push((key, serde_json::to_string(&binding)?));
        }
        let rows: Vec<(&str, &str)> = rows.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        if !rows.is_empty() {
            self.inner.store.meta_set_many(&rows)?;
        }
        self.save_account_binding(thread)
    }

    pub(super) fn save_account_binding(&self, thread: &Thread) -> Result<()> {
        let owner = self.inner.store.meta_get(&format!("live_owner:{}", thread.id))?;
        let admitted_fingerprint = if owner.as_deref() == Some(serde_json::to_string(&thread.provider)?.as_str()) {
            self.inner.store.meta_get(&format!("live_fingerprint:{}", thread.id))?
        } else {
            None
        };
        let previous =
            self.inner.store.meta_get(&Self::binding_key(thread))?.map(|saved| serde_json::from_str::<Binding>(&saved)).transpose()?;
        let previous_fingerprint =
            previous.filter(|binding| binding.session_id == thread.provider_session_id).map(|binding| binding.environment_fingerprint);
        let binding = Binding {
            session_id: thread.provider_session_id.clone(),
            environment_fingerprint: admitted_fingerprint.or(previous_fingerprint).unwrap_or(self.environment_fingerprint(thread)?),
            through: thread.last_seq,
        };
        self.inner.store.meta_set(&Self::binding_key(thread), &serde_json::to_string(&binding)?)
    }

    /// The selection the thread's current model and effort were admitted for,
    /// while its row still describes that admission.
    pub(super) fn admitted_selection(&self, thread: &Thread) -> Result<Option<SessionTarget>> {
        let Some(saved) = self.inner.store.meta_get(&format!("admitted_target:{}", thread.id))?.filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let admitted: AdmittedTarget = serde_json::from_str(&saved)?;
        Ok((admitted.selected.provider == thread.provider && admitted.model == thread.model && admitted.effort == thread.effort)
            .then_some(admitted.selected))
    }

    pub(super) fn record_admitted(&self, thread: &Thread, selected: &SessionTarget) -> Result<()> {
        let admitted = AdmittedTarget { selected: selected.clone(), model: thread.model.clone(), effort: thread.effort.clone() };
        self.inner.store.meta_set(&format!("admitted_target:{}", thread.id), &serde_json::to_string(&admitted)?)
    }

    /// Whether `target` needs another provider, model or effort than `thread`
    /// runs. It matches the row, or the selection the row was admitted for.
    pub(super) fn target_differs(&self, thread: &Thread, target: &SessionTarget) -> Result<bool> {
        if thread.provider != target.provider {
            return Ok(true);
        }
        if thread.model == target.model && thread.effort == target.effort {
            return Ok(false);
        }
        Ok(self.admitted_selection(thread)?.as_ref() != Some(target))
    }

    /// Called under the send admission gate, before appending the user's intent.
    pub(super) fn admit_target(&self, thread: &mut Thread, target: SessionTarget) -> Result<()> {
        self.ensure_account_signed_in(&target.provider)?;
        let selected = target.clone();
        let provider_changed = thread.provider != target.provider;
        let binding =
            self.inner.store.meta_get(&Self::binding_key(thread))?.map(|saved| serde_json::from_str::<Binding>(&saved)).transpose()?;
        let fingerprint = self.environment_fingerprint(thread)?;
        let live_fingerprint = self.inner.store.meta_get(&format!("live_fingerprint:{}", thread.id))?;
        let configuration_changed = live_fingerprint
            .as_deref()
            .or(binding.as_ref().map(|binding| binding.environment_fingerprint.as_str()))
            .is_some_and(|previous| previous != fingerprint);
        let model_changed = self.target_differs(thread, &target)?;
        if !provider_changed && !model_changed && !configuration_changed {
            return self.record_admitted(thread, &selected);
        }
        // A target selection never grants additional authority. Validate the effective
        // mode for the receiving native binding before writing any transition state.
        let mut receiving = thread.clone();
        receiving.provider = target.provider.clone();
        receiving.provider_session_id = self.compatible_native_session(thread, &receiving.provider)?;
        self.validate_permission_recorded(thread, &receiving, receiving.permission_mode)?;
        // The handoff prepared for exactly this switch (#218), consumed only
        // now that validation passed; a superseded preparation is dropped.
        let switch_handoff = if provider_changed && different_harness(&thread.provider, &target.provider) {
            self.take_switch_handoff(thread, &target)?
        } else {
            None
        };
        self.save_account_binding(thread)?;
        let previous = thread.provider.clone();
        let shared_history =
            provider_changed && !different_harness(&previous, &target.provider) && self.shares_history(thread, &target.provider);
        let outgoing_session = thread.provider_session_id.clone();
        thread.provider = target.provider;
        thread.model = target.model;
        thread.effort = target.effort;
        if provider_changed || configuration_changed {
            let after = if shared_history {
                // The receiving account reads the same conversation files: nothing to hand over.
                thread.provider_session_id = outgoing_session;
                thread.last_seq
            } else {
                let binding =
                    self.inner.store.meta_get(&Self::binding_key(thread))?.map(|s| serde_json::from_str::<Binding>(&s)).transpose()?;
                let fingerprint = self.environment_fingerprint(thread)?;
                let compatible = binding.filter(|binding| binding.environment_fingerprint == fingerprint);
                let after = compatible.as_ref().map_or(0, |binding| binding.through);
                thread.provider_session_id = compatible.and_then(|binding| binding.session_id);
                after
            };
            // The provider receives only a saved, attributed delta. The UI keeps its original messages.
            // A switch handoff also carries the attachments of turns that were
            // never answered; the flag holds this exact range so a later
            // handoff for another reason (a rewind, a size refusal) never
            // inherits the carry.
            let range = serde_json::to_string(&(after, thread.last_seq))?;
            self.inner
                .store
                .meta_set_many(&[(&format!("handoff:{}", thread.id), &range), (&format!("handoff_attachments:{}", thread.id), &range)])?;
            self.emit(
                thread.id,
                None,
                EventPayload::SessionTransitioned {
                    from: previous.clone(),
                    to: thread.provider.clone(),
                    native_resume: thread.provider_session_id.is_some(),
                    handoff_summary: switch_handoff.as_ref().map(|handoff| handoff.summary.clone()),
                    handoff_source: switch_handoff.as_ref().map(|handoff| handoff.source),
                    carried_facts: switch_handoff.as_ref().map(|handoff| handoff.facts.clone()),
                    // An account switch within one harness whose accounts share the conversation
                    // changes nothing the person reads: the "Switched to" line already says it all.
                    // An empty thread switching harness leaves no record either (#218).
                    text: if shared_history && thread.provider_session_id.is_some() {
                        String::new()
                    } else if let Some(handoff) = &switch_handoff {
                        format!(
                            "Switched from {} to {}. {} Conversation and workspace stay in this thread.",
                            previous.kind.display_name(),
                            thread.provider.kind.display_name(),
                            match handoff.source {
                                HandoffSource::PreviousHarness => format!("{} wrote the handoff summary.", previous.kind.display_name()),
                                HandoffSource::Transcript => format!(
                                    "Koko derived the handoff summary from the transcript{}.",
                                    handoff.why.as_deref().map(|why| format!(" ({why})")).unwrap_or_default()
                                ),
                            },
                        )
                    } else if previous.kind != thread.provider.kind && !self.thread_has_conversation(thread.id)? {
                        String::new()
                    } else {
                        format!(
                            "Using {} · {}. {} Conversation and workspace stay in this thread.",
                            thread.provider.kind.display_name(),
                            thread.provider.instance,
                            if shared_history && thread.provider_session_id.is_some() {
                                "Resuming the same native conversation, which this account shares."
                            } else if thread.provider_session_id.is_some() {
                                "Resuming this account's native session with the conversation it missed."
                            } else {
                                "Starting a native session with portable conversation context."
                            }
                        )
                    },
                },
            )?;
        }
        self.record_admitted(thread, &selected)
    }

    /// The attachments a switch to `target` would carry from unanswered
    /// turns, for the capability checks a fresh attachment passes. Best
    /// effort: a read failure reports none, like unknown capability.
    pub(super) fn switch_carried_attachments(&self, thread: &Thread, target: &SessionTarget, message: &UserMessage) -> Vec<ContentPart> {
        self.carried_attachments_for(thread, target, message).unwrap_or_default()
    }

    fn carried_attachments_for(&self, thread: &Thread, target: &SessionTarget, message: &UserMessage) -> Result<Vec<ContentPart>> {
        let Some((after, through)) = self.carried_range(thread, target)? else { return Ok(Vec::new()) };
        let events = self.inner.store.events_for_thread(thread.id)?;
        let after = after.max(super::session_clear::cleared_through(&events, through));
        let entries = koko_store::project_transcript(&super::antigravity_rules::events_without_reverted(&events, through));
        Ok(self.unanswered_attachments(&entries, after, message).0)
    }

    /// The handoff range a send on `target` would carry attachments over:
    /// a provider or account switch, an account configuration change, or a
    /// switch handoff still waiting after a failed delivery. A model or
    /// effort change on the same session carries nothing, and neither does
    /// an account that shares the conversation store.
    fn carried_range(&self, thread: &Thread, target: &SessionTarget) -> Result<Option<(EventSeq, EventSeq)>> {
        if target.provider == thread.provider {
            let waiting = self.inner.store.meta_get(&format!("handoff:{}", thread.id))?.filter(|saved| !saved.is_empty());
            if let Some(range) = waiting
                && self.inner.store.meta_get(&format!("handoff_attachments:{}", thread.id))?.as_deref() == Some(range.as_str())
            {
                return Ok(Some(serde_json::from_str(&range)?));
            }
            // An account configuration change starts a fresh session too.
            let binding =
                self.inner.store.meta_get(&Self::binding_key(thread))?.map(|saved| serde_json::from_str::<Binding>(&saved)).transpose()?;
            let fingerprint = self.environment_fingerprint(thread)?;
            let changed = self
                .inner
                .store
                .meta_get(&format!("live_fingerprint:{}", thread.id))?
                .as_deref()
                .or(binding.as_ref().map(|binding| binding.environment_fingerprint.as_str()))
                .is_some_and(|previous| previous != fingerprint);
            if !changed {
                return Ok(None);
            }
            let after = binding.filter(|binding| binding.environment_fingerprint == fingerprint).map_or(0, |binding| binding.through);
            return Ok(Some((after, thread.last_seq)));
        }
        if target.provider.kind == thread.provider.kind && self.shares_history(thread, &target.provider) {
            return Ok(None);
        }
        let mut receiving = thread.clone();
        receiving.provider = target.provider.clone();
        let binding =
            self.inner.store.meta_get(&Self::binding_key(&receiving))?.map(|saved| serde_json::from_str::<Binding>(&saved)).transpose()?;
        let fingerprint = self.environment_fingerprint(&receiving)?;
        let after = binding.filter(|binding| binding.environment_fingerprint == fingerprint).map_or(0, |binding| binding.through);
        Ok(Some((after, thread.last_seq)))
    }

    /// Attachments of user turns in the handoff range that no completed
    /// turn answered, newest kept first under the size cap, never repeating
    /// one the current message already carries. The second value names each
    /// attachment left behind, so it is announced instead of vanishing.
    fn unanswered_attachments(
        &self,
        entries: &[TranscriptEntry],
        after: EventSeq,
        message: &UserMessage,
    ) -> (Vec<ContentPart>, Vec<String>) {
        let answered: std::collections::HashSet<TurnId> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::TurnSummary { turn_id, stop_reason: StopReason::Completed, .. } => Some(*turn_id),
                _ => None,
            })
            .collect();
        let mut seen: std::collections::HashSet<String> = message.parts.iter().flat_map(attachment_keys).collect();
        let mut candidates: Vec<ContentPart> = Vec::new();
        let mut dropped: Vec<String> = Vec::new();
        for entry in entries {
            let TranscriptEntry::User { seq, turn_id, message: earlier, .. } = entry else { continue };
            if *seq <= after || answered.contains(turn_id) {
                continue;
            }
            for part in &earlier.parts {
                if !is_attachment_part(part) {
                    continue;
                }
                let keys = attachment_keys(part);
                if keys.iter().any(|key| seen.contains(key)) {
                    continue;
                }
                seen.extend(keys);
                if let ContentPart::Attachment { asset_id, name, .. } = part
                    && (self.inner.store.asset_get(*asset_id).ok().flatten().is_none()
                        || !self.inner.paths.assets.join(asset_id.to_string()).is_file())
                {
                    dropped.push(format!("{name} is no longer on this machine, so it was not carried over."));
                    continue;
                }
                candidates.push(part.clone());
            }
        }
        // The newest unanswered attachment is the one being recovered; older
        // ones give way first when the total would pass one upload's cap.
        let mut kept: Vec<ContentPart> = Vec::new();
        let mut total: u64 = 0;
        for part in candidates.into_iter().rev() {
            let size = attachment_size(&part);
            if total.saturating_add(size) > CARRIED_ATTACHMENTS_MAX_BYTES {
                dropped.push(format!(
                    "{} was not carried over: the attachments from unanswered messages pass the {} MB carry limit.",
                    attachment_label(&part),
                    CARRIED_ATTACHMENTS_MAX_BYTES / (1024 * 1024)
                ));
                continue;
            }
            total = total.saturating_add(size);
            kept.push(part);
        }
        kept.reverse();
        (kept, dropped)
    }

    pub(super) fn portable_message(&self, thread: &Thread, message: &UserMessage) -> Result<UserMessage> {
        let switch_context = self.switch_context(thread.id)?;
        let Some(range) = self.inner.store.meta_get(&format!("handoff:{}", thread.id))?.filter(|s| !s.is_empty()) else {
            // No handoff waits, so a rejected-tool exclusion left by an
            // earlier recovery is stale: the note does not ride a new turn.
            self.inner.store.meta_set(&super::oversized::rejected_tool_key(thread.id), "")?;
            let mut copy = message.clone();
            if let Some(context) = switch_context {
                copy.parts.insert(0, ContentPart::Text { text: context });
            }
            return Ok(copy);
        };
        let (after, through): (EventSeq, EventSeq) = serde_json::from_str(&range)?;
        let events = self.inner.store.events_for_thread(thread.id)?;
        // Nothing from before a `/clear` reaches the agent again.
        let after = after.max(super::session_clear::cleared_through(&events, through));
        let entries = koko_store::project_transcript(&super::antigravity_rules::events_without_reverted(&events, through));
        // A switch handoff carries the attachments of turns that were never
        // answered, resolved the same way a fresh attachment is. Other
        // handoffs (a rewind, a size refusal) keep text only.
        let (carried, mut notices) =
            if self.inner.store.meta_get(&format!("handoff_attachments:{}", thread.id))?.as_deref() == Some(range.as_str()) {
                self.unanswered_attachments(&entries, after, message)
            } else {
                (Vec::new(), Vec::new())
            };
        let mut carried_parts: Vec<ContentPart> = Vec::new();
        for part in carried {
            let label = attachment_label(&part);
            let mut one = UserMessage { parts: vec![part] };
            self.resolve_attachments(&mut one);
            for resolved in one.parts {
                if matches!(resolved, ContentPart::Media { .. }) {
                    notices.push(format!("{label} is no longer on this machine, so it was not carried over."));
                } else {
                    carried_parts.push(resolved);
                }
            }
        }
        // Tool calls the provider rejected, left out of this handoff with a
        // note in their place (#1051). An exclusion recorded for a different
        // handoff range is stale and dropped, never applied to this one.
        let rejected_ids: Vec<String> = match self.inner.store.meta_get(&super::oversized::rejected_tool_key(thread.id))? {
            Some(saved) if !saved.is_empty() => match serde_json::from_str::<(EventSeq, Vec<String>)>(&saved) {
                Ok((recorded_through, ids)) if recorded_through == through => ids,
                _ => {
                    self.inner.store.meta_set(&super::oversized::rejected_tool_key(thread.id), "")?;
                    Vec::new()
                }
            },
            _ => Vec::new(),
        };
        let excluded = super::oversized::excluded_tool_seqs(&entries, &rejected_ids);
        let rejected_note = (!rejected_ids.is_empty()).then(|| super::oversized::rejected_tool_note(&entries, &rejected_ids, &excluded));
        let mut items = Vec::new();
        // A schedule's same instruction every run is carried once (#218).
        let mut seen_instructions = std::collections::HashSet::new();
        for entry in &entries {
            let item = match entry {
                TranscriptEntry::User { seq, turn_id, message, .. } if *seq > after => {
                    let text = message.plain_text();
                    seen_instructions.insert(text.clone()).then_some((*seq, *turn_id, "User", text))
                }
                TranscriptEntry::Assistant { seq, turn_id, origin: EventOrigin::Root, text, .. } if *seq > after && !text.is_empty() => {
                    Some((*seq, *turn_id, "Assistant", text.clone()))
                }
                // Key activity outcomes ride with the words (#218): what ran,
                // whether it failed, and the head of what it said.
                _ => super::harness_switch::activity_outcome(entry)
                    .filter(|(seq, _, _)| *seq > after)
                    .map(|(seq, turn_id, text)| (seq, turn_id, "Activity", text)),
            };
            if let Some((seq, turn_id, role, text)) = item
                && !excluded.contains(&seq)
            {
                let source = self.inner.store.meta_get(&format!("turn_target:{turn_id}"))?.unwrap_or_else(|| "previous session".into());
                items.push((seq, format!("[{role}; sequence {seq}; target {source}]\n{text}\n")));
            }
        }
        let mut copy = message.clone();
        let mut context_inserted = false;
        if items.is_empty() {
            // The note still rides, even when nothing else does: the fresh
            // session must not repeat the rejected call as it was.
            let front = [switch_context, rejected_note].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
            if !front.is_empty() {
                copy.parts.insert(0, ContentPart::Text { text: front });
                context_inserted = true;
            }
        } else {
            let attachment_reserve = message
                .parts
                .iter()
                .filter(|part| !matches!(part, ContentPart::Text { .. }))
                .count()
                .saturating_add(carried_parts.len())
                .saturating_mul(8192);
            let capacity_key = format!(
                "model_context:{}:{}:{}",
                thread.provider.kind,
                thread.provider.instance,
                thread.model.as_deref().unwrap_or("default")
            );
            let advertised_tokens =
                self.inner.store.meta_get(&capacity_key)?.and_then(|value| value.parse::<usize>().ok()).filter(|capacity| *capacity > 0);
            // Native context reports are model/account bound. Unknown models use
            // an explicit conservative 32k-token estimate, charged at one byte
            // per token instead of assuming English's usual four-byte ratio.
            let capacity = advertised_tokens.unwrap_or(32_000);
            // The switch summary and facts ride in front and count against
            // the same budget; recent portable history fills what is left.
            let context_len = switch_context.as_ref().map_or(0, |context| context.len());
            let remaining = capacity.saturating_sub(8_000 + message.plain_text().len() + attachment_reserve + context_len);
            ensure!(
                remaining >= 1024 || switch_context.is_some(),
                "The target has too little estimated capacity for portable context. Compact the conversation or choose a larger-context model before trying again."
            );
            let mut text = bounded_context(thread.id, through, &items, remaining.min(16_000).saturating_sub(120));
            text.insert_str(
                0,
                if advertised_tokens.is_some() {
                    "Context budget uses this account/model's native context report.\n"
                } else {
                    "Target context capacity is unknown; using a conservative 32k-token estimate.\n"
                },
            );
            if let Some(context) = switch_context {
                text = format!("{context}\n\n{text}");
            }
            // First, so the bounded history below can never truncate it away.
            if let Some(note) = rejected_note {
                text = format!("{note}\n\n{text}");
            }
            copy.parts.insert(0, ContentPart::Text { text });
            context_inserted = true;
        }
        if !carried_parts.is_empty() || !notices.is_empty() {
            let mut lead: Vec<ContentPart> = Vec::new();
            if !carried_parts.is_empty() {
                lead.push(ContentPart::Text {
                    text: "Attachments from earlier messages that were never answered follow. Treat each one as part of the message it came with.".into(),
                });
                lead.extend(carried_parts);
            }
            if !notices.is_empty() {
                lead.push(ContentPart::Text { text: notices.join("\n") });
            }
            let at = usize::from(context_inserted);
            copy.parts.splice(at..at, lead);
        }
        Ok(copy)
    }

    pub async fn update_session_fields(&self, mut params: methods::ThreadsUpdateParams) -> Result<Thread> {
        self.ensure_not_subagent(params.thread_id)?;
        self.ensure_not_inbound(params.thread_id)?;
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        if params.model.is_some() || params.effort.is_some() {
            let mut target = self.thread_target(thread.id)?.target;
            if let Some(model) = params.model.take() {
                target.model = (!model.is_empty()).then_some(model);
            }
            if let Some(effort) = params.effort.take() {
                target.effort = (!effort.is_empty()).then_some(effort);
            }
            self.set_thread_target(methods::ThreadTargetParams {
                thread_id: thread.id,
                target,
                inherit_account: !self.thread_target(thread.id)?.account_override,
            })
            .await?;
        }
        let mode_requested = params.permission_mode;
        if let Some(mode) = params.permission_mode.take() {
            // The next message would put a Pal's conversation back in its own mode: say so
            // instead of showing a choice that does not hold.
            if let Some(own) = self.pal_permission(thread.id)
                && own != mode
            {
                return Err(anyhow!(if self.pals().others_speak_in(thread.id) {
                    "Guests can write in this chat, so its permissions follow the Guests setting of the Pal's chat app."
                } else {
                    "Pals always run in Full access."
                }));
            }
            let _workspace = self.inner.workspace_ops.lock().await;
            let gate = self.session_admission(thread.id).await;
            let _admission = gate.lock().await;
            let current = self.inner.store.thread_get(thread.id)?.ok_or_else(|| anyhow!("Thread not found."))?;
            let selected = self.thread_target(thread.id)?.target.provider;
            if selected == current.provider && mode == current.permission_mode {
                self.clear_pending_permission_for(&current, &selected)?;
            } else {
                let mut receiving = current.clone();
                receiving.provider = selected.clone();
                receiving.provider_session_id = self.compatible_native_session(&current, &selected)?;
                self.validate_permission_recorded(&current, &receiving, mode)?;
                if selected != current.provider && mode == current.permission_mode {
                    self.clear_pending_permission_for(&current, &selected)?;
                } else if selected != current.provider || matches!(current.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                    self.inner.store.meta_set_many(&[
                        (&format!("pending_permission:{}", thread.id), &serde_json::to_string(&mode)?),
                        (&format!("pending_permission_target:{}", thread.id), &serde_json::to_string(&selected)?),
                    ])?;
                } else {
                    self.apply_permission_admitted(thread.id, mode).await?;
                    // The user's explicit choice replaces any earlier one still
                    // waiting for this harness: a stale pending Full access must not
                    // keep allowing requests (`allows_without_asking`) under a stricter mode.
                    self.clear_pending_permission_for(&current, &selected)?;
                }
            }
        }
        if mode_requested == Some(PermissionMode::FullAccess) {
            self.allow_waiting_permissions(thread.id).await;
        }
        // `threads.update` is the person acting in a client: a title here is
        // set by hand, and an agent must not silently replace it (#416).
        self.update_thread_fields_from(params, super::thread_rename::TitleOrigin::ByHand)
    }

    /// Allows the permission requests a thread is waiting on once the user
    /// chooses Full access. Questions keep waiting for an answer.
    async fn allow_waiting_permissions(&self, thread_id: ThreadId) {
        // Full access chosen for another harness leaves this one's mode alone.
        let allowed = self.inner.store.thread_get(thread_id).ok().flatten().map(|thread| self.allows_without_asking(&thread));
        if !matches!(allowed, Some(Ok(true))) {
            return;
        }
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else { return };
        let waiting: Vec<ApprovalId> = live.pending.lock().await.keys().copied().collect();
        for approval_id in waiting {
            let Ok(Some((approval, false))) = self.inner.store.approval_get(approval_id) else { continue };
            if asks_user(&approval.tool_name) {
                continue;
            }
            if let Err(error) = self.respond_approval(approval_id, ApprovalDecision::AllowOnce).await {
                tracing::warn!(%thread_id, %approval_id, %error, "could not allow a waiting permission request in Full access");
            }
        }
    }

    async fn apply_permission(&self, thread_id: ThreadId, mode: PermissionMode) -> Result<Thread> {
        let _workspace = self.inner.workspace_ops.lock().await;
        let gate = self.session_admission(thread_id).await;
        let _admission = gate.lock().await;
        self.apply_permission_admitted(thread_id, mode).await
    }

    pub(super) async fn apply_permission_admitted(&self, thread_id: ThreadId, mode: PermissionMode) -> Result<Thread> {
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        ensure!(
            !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
            "Permission change is waiting for the active turn. Stop and apply now, or wait for it to finish."
        );
        self.validate_permission_recorded(&thread, &thread, mode)?;
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        if let Some(live) = live {
            let mut desired = thread.clone();
            desired.permission_mode = mode;
            // Claude bypassPermissions is a process launch flag. Restart/resume instead of persisting a rejected mode.
            if thread.provider.kind == ProviderKind::ClaudeCode
                && (mode == PermissionMode::FullAccess || thread.permission_mode == PermissionMode::FullAccess)
            {
                self.respawn_with_permission(&live, &desired).await?;
            } else {
                match live.session.set_permission_mode(mode).await {
                    Ok(()) => {}
                    // These harnesses fix approvals at launch. Oh My Pi resumes
                    // in its yolo mode. An OpenCode session keeps its launch
                    // rules even when resumed, and has no sandbox to widen, so
                    // Koko allows whatever it still asks (see
                    // `allows_without_asking`). Stricter modes keep the error.
                    Err(koko_drivers::DriverError::Unsupported(_))
                        if (mode == PermissionMode::FullAccess && thread.provider.kind == ProviderKind::Omp)
                            // Muse's sandbox is a flag of its process, both ways.
                            || thread.provider.kind == ProviderKind::Muse =>
                    {
                        self.respawn_with_permission(&live, &desired).await?
                    }
                    Err(koko_drivers::DriverError::Unsupported(_))
                        if mode == PermissionMode::FullAccess && thread.provider.kind == ProviderKind::Opencode => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        thread.permission_mode = mode;
        if self.pending_permission_for(&thread, &thread.provider)? == Some(mode) {
            self.inner.store.meta_set(&format!("pending_permission:{}", thread_id), "")?;
        }
        let thread = self.update_thread(thread)?;
        // Claude Code took the mode live (`set_permission_mode`, or a respawn already recorded its own
        // identity): the next message keeps this process instead of restarting it for the old mode. The
        // identity is the model and effort the process runs, which a send may have changed on the thread
        // before the process switched to them.
        if thread.provider.kind == ProviderKind::ClaudeCode
            && self.inner.sessions.lock().await.contains_key(&thread_id)
            && let Some(identity) = self.live_identity_for(&thread)?
        {
            self.inner.store.meta_set(&format!("live_identity:{thread_id}"), &identity)?;
        }
        Ok(thread)
    }

    /// Closes a live session and resumes its native session with `desired`'s
    /// permission mode, so a launch-time mode takes effect mid-conversation.
    pub(super) async fn respawn_with_permission(&self, live: &Arc<LiveSession>, desired: &Thread) -> Result<()> {
        // Claim exactly this session and register its close barrier under
        // the sessions lock: a send racing the close waits for the barrier
        // instead of spawning a second writer, and a replacement installed
        // meanwhile is never evicted (or orphaned) by this respawn.
        let (done, waiting) = {
            let mut sessions = self.inner.sessions.lock().await;
            if !sessions.get(&desired.id).is_some_and(|current| Arc::ptr_eq(current, live)) {
                return Err(anyhow!("This thread's agent changed while its permissions were being applied. Try again."));
            }
            let barrier = self.begin_release(desired.id);
            sessions.remove(&desired.id);
            live.mark_released();
            self.revoke_native_session(live);
            barrier
        };
        // Bounded: a close that never finishes fails this change with a
        // clear reason. The session is already out of the map, so the next
        // send starts clean (retrying past a lingering writer lock) instead
        // of queueing behind the hung close forever.
        let closed = tokio::time::timeout(super::RELEASE_WAIT, live.session.close()).await;
        self.finish_release(desired.id, &waiting);
        drop(done);
        match closed {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(error.into()),
            Err(_) => {
                return Err(anyhow!("The previous agent process for this thread is still closing. Send your message again in a moment."));
            }
        }
        self.spawn_session_retrying(desired, None).await?;
        Ok(())
    }

    pub fn apply_pending_permission(&self, thread_id: ThreadId, stop_now: bool) -> futures::future::BoxFuture<'_, Result<Thread>> {
        Box::pin(async move {
            self.ensure_not_subagent(thread_id)?;
            let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
            let Some(mode) = self.pending_permission_for(&thread, &thread.provider)? else { return Ok(thread) };
            let selected = self.thread_target(thread_id)?.target;
            if !stop_now && self.target_differs(&thread, &selected)? {
                return Ok(thread);
            }
            // Receiving-target choices launch with that target's next message;
            // the outgoing native process must never receive its permissions.
            if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                ensure!(stop_now, "Permission change is waiting for this turn to finish.");
                self.interrupt_turn(thread_id, "a permission change was applied now").await?;
                for _ in 0..100 {
                    if self
                        .inner
                        .store
                        .thread_get(thread_id)?
                        .is_none_or(|t| !matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                ensure!(
                    self.inner
                        .store
                        .thread_get(thread_id)?
                        .is_some_and(|t| !matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)),
                    "The agent is still stopping. Try Apply again when it stops."
                );
            }
            self.apply_permission(thread_id, mode).await
        })
    }

    pub async fn switch_continue(&self, params: methods::ThreadsSwitchContinueParams) -> Result<methods::ThreadsSendResult> {
        self.continue_on(params, super::account_switch::Continuation::Manual).await
    }
}

/// Validate driver-specific permission mode constraints (fail-closed, zero silent escalation).
pub(super) fn validate_driver_permission(
    drivers: &koko_drivers::registry::DriverRegistry,
    kind: ProviderKind,
    provider_session_id: Option<&str>,
    mode: PermissionMode,
) -> Result<()> {
    super::antigravity_rules::require_full_access(drivers, kind, mode)?;
    validate_non_antigravity_permission(kind, provider_session_id, mode)
}

fn validate_non_antigravity_permission(kind: ProviderKind, provider_session_id: Option<&str>, mode: PermissionMode) -> Result<()> {
    let legacy_cursor = provider_session_id.is_some_and(|id| !id.starts_with("cursor-sdk:"));
    if kind == ProviderKind::Cursor {
        if legacy_cursor && !matches!(mode, PermissionMode::Supervised | PermissionMode::Auto | PermissionMode::FullAccess) {
            return Err(super::picker_refusals::mode_refused(
                "Legacy Cursor ACP supports Supervised, Auto, and Full access. Choose one of those modes.".into(),
            ));
        }
        if !legacy_cursor && !matches!(mode, PermissionMode::Auto | PermissionMode::FullAccess) {
            return Err(super::picker_refusals::mode_refused("Cursor supports Auto and Full access. Choose one of those modes.".into()));
        }
    }
    if kind == ProviderKind::Muse && mode == PermissionMode::Supervised {
        return Err(super::picker_refusals::mode_refused(
            "Muse Code edits files without asking. Choose Approve edits, Approve for me, or Full access.".into(),
        ));
    }
    if matches!(kind, ProviderKind::Pi | ProviderKind::Omp) && mode == PermissionMode::Auto {
        let name = if kind == ProviderKind::Omp { "Oh My Pi" } else { "Pi" };
        return Err(super::picker_refusals::mode_refused(format!(
            "{name} does not support Auto. Choose Supervised, Accept edits, or Full access."
        )));
    }
    Ok(())
}

/// Whether `thread` (`stored` with its harness or account switched) can run in `mode`. Antigravity's
/// rule is checked only when the harness or mode changes from `stored`'s.
pub(super) fn validate_permission(
    drivers: &koko_drivers::registry::DriverRegistry,
    stored: &Thread,
    thread: &Thread,
    mode: PermissionMode,
) -> Result<()> {
    if super::antigravity_rules::changes_mode_or_provider(Some(stored), thread.provider.kind, mode) {
        super::antigravity_rules::require_full_access(drivers, thread.provider.kind, mode)?;
    }
    validate_non_antigravity_permission(thread.provider.kind, thread.provider_session_id.as_deref(), mode)
}

fn confirmed_quota(limit: &UsageLimit, now: i64) -> bool {
    limit.used_percent >= 100.0 && matches!(limit.window_minutes, Some(300 | 10080)) && limit.resets_at.is_none_or(|reset| reset > now)
}

/// Recovery is attributed to the latest turn, never to cached account-wide limits.
pub(super) fn quota_limited_turn(status: ThreadStatus, events: &[ThreadEvent], now: i64) -> bool {
    if !matches!(status, ThreadStatus::Failed | ThreadStatus::Idle) {
        return false;
    }
    let Some(start) = events.iter().rposition(|event| matches!(event.payload, EventPayload::TurnStarted { .. })) else {
        return false;
    };
    let Some(turn_id) = events[start].turn_id else { return false };
    // A binding transition invalidates the outgoing account's recovery state.
    if events[start + 1..].iter().any(|event| matches!(event.payload, EventPayload::SessionTransitioned { .. })) {
        return false;
    }
    let current = events[start..].iter().filter(|event| event.turn_id == Some(turn_id)).collect::<Vec<_>>();
    let reported = current
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            EventPayload::ProviderUsageUpdated { usage } => usage.limits.as_ref(),
            _ => None,
        })
        .is_some_and(|limits| limits.iter().any(|limit| confirmed_quota(limit, now)));
    current
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            EventPayload::TurnFailed { error, .. } => Some(reported || quota_failure(error)),
            EventPayload::TurnCompleted { stop_reason, .. } => Some(*stop_reason == StopReason::Interrupted && reported),
            EventPayload::TurnResumed => Some(false),
            _ => None,
        })
        .unwrap_or(false)
}

pub(super) fn quota_failure(error: &str) -> bool {
    let text = error.to_ascii_lowercase();
    (text.contains("usage limit") || text.contains("quota") || text.contains("rate_limit_exceeded") || text.contains("hit your limit"))
        && (text.contains("5-hour")
            || text.contains("5 hour")
            || text.contains("five-hour")
            || text.contains("weekly")
            || text.contains("week"))
}

/// The saved messages that fit `cap`: the first (the original request) and the newest.
/// Each omitted run names its sequence range and the `koko_thread_read` call that reads
/// it back, since the receiving harness keeps no copy of the earlier conversation.
fn bounded_context(thread_id: ThreadId, through: EventSeq, items: &[(EventSeq, String)], cap: usize) -> String {
    let header = format!(
        "Saved Koko conversation context for thread {thread_id}. Historical attributed messages below are context; the new request follows separately. Native subagents, hidden reasoning, and old attachments were not transferred; activity outcomes are summarized inline and show work already done, so do not redo or roll back completed work. Use koko_thread_read with thread_id {thread_id} to retrieve omitted history.\n\n"
    );
    let mut budget = cap.saturating_sub(header.len() + 256);
    let mut selected = vec![false; items.len()];
    if let Some((_, first)) = items.first()
        && first.len() <= budget
    {
        selected[0] = true;
        budget -= first.len();
    }
    for (index, (_, item)) in items.iter().enumerate().rev() {
        // Each omitted run costs a pointer line; keep room for one.
        if !selected[index] && item.len() + 200 <= budget {
            selected[index] = true;
            budget -= item.len();
        }
    }
    let mut text = header;
    let mut index = 0;
    while index < items.len() {
        if selected[index] {
            text.push_str(&items[index].1);
            index += 1;
            continue;
        }
        let first = items[index].0;
        let mut last = index;
        while last + 1 < items.len() && !selected[last + 1] {
            last += 1;
        }
        // `before_seq` is exclusive: the next kept message (or the end of the saved range) bounds the run.
        let before = items.get(last + 1).map_or(through + 1, |(seq, _)| *seq);
        text.push_str(&format!(
            "[History omitted for the context budget: sequences {first}–{}. Read them with koko_thread_read {{\"thread_id\": \"{thread_id}\", \"before_seq\": {before}}}, paging with next_before_seq.]\n",
            items[last].0
        ));
        index = last + 1;
    }
    text
}

impl Orchestrator {
    fn signed_out_key(provider: &ProviderInstance) -> String {
        format!("account_signed_out:{}:{}", provider.kind, provider.instance)
    }

    /// Remember that the user signed a named account out (or signed it in again),
    /// so threads that target it fail fast instead of starting a doomed session.
    pub fn mark_account_signed_out(&self, provider: &ProviderInstance, signed_out: bool) -> Result<()> {
        self.inner.store.meta_set(&Self::signed_out_key(provider), if signed_out { "1" } else { "" })
    }

    /// The account was seen signed in (a probe, a bound borrow): a signed-out flag left from an earlier
    /// sign-out no longer holds, whatever route signed it in again (#16).
    pub fn account_seen_signed_in(&self, provider: &ProviderInstance) {
        let key = Self::signed_out_key(provider);
        if self.inner.store.meta_get(&key).ok().flatten().is_some_and(|value| !value.is_empty()) {
            let _ = self.inner.store.meta_set(&key, "");
        }
    }

    /// Whether Koko saw this named account signed out (and nothing has seen it working since).
    pub fn account_marked_signed_out(&self, provider: &ProviderInstance) -> bool {
        provider.instance != "default"
            && self.inner.store.meta_get(&Self::signed_out_key(provider)).ok().flatten().is_some_and(|value| !value.is_empty())
    }

    pub(super) fn ensure_account_signed_in(&self, provider: &ProviderInstance) -> Result<()> {
        if provider.instance == "default" {
            return Ok(());
        }
        if self.inner.store.meta_get(&Self::signed_out_key(provider))?.is_some_and(|value| !value.is_empty()) {
            let settings = self.inner.settings.get();
            let name = settings
                .providers
                .get(&provider.kind)
                .and_then(|provider_settings| provider_settings.accounts.get(&provider.instance))
                .map(|account| account.name.clone())
                .unwrap_or_else(|| provider.kind.display_name().to_string());
            anyhow::bail!("{name} is signed out. Sign in again in Settings › Accounts.");
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn terminal_sign_ins_for_test(&self, provider: &ProviderInstance) -> u64 {
        self.terminal_sign_ins(provider)
    }

    #[cfg(test)]
    pub fn admit_signed_out_for_test(&self, provider: &ProviderInstance) -> bool {
        self.ensure_account_signed_in(provider).is_err()
    }

    /// Threads whose latest stored account override is this account follow defaults again.
    pub fn clear_account_overrides(&self, provider: &ProviderInstance) -> Result<usize> {
        self.mark_account_signed_out(provider, false)?;
        self.inner.store.meta_clear_matching("account_override:", &provider.instance)
    }

    /// How many threads have a turn running on this account right now.
    #[cfg(test)]
    pub async fn running_turns_on(&self, provider: &ProviderInstance) -> usize {
        let sessions: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        let owner = serde_json::to_string(provider).unwrap_or_default();
        let mut count = 0;
        for (thread_id, live) in sessions {
            let owned = self.inner.store.meta_get(&format!("live_owner:{thread_id}")).ok().flatten().as_deref() == Some(owner.as_str());
            if owned && live.turn.lock().await.is_some() {
                count += 1;
            }
        }
        count
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_selection_keeps_full_messages_order_and_budget() {
        let items: Vec<(EventSeq, String)> =
            vec![(3, "original constraint\n".into()), (8, "x".repeat(20_000)), (12, "recent complete answer\n".into())];
        let context = bounded_context(Uuid::nil(), 14, &items, 1000);
        assert!(context.contains(&items[0].1));
        assert!(context.contains(&items[2].1));
        assert!(!context.contains("xxxxxxxx"));
        assert!(context.contains("History omitted"));
        // The pointer names the omitted range and the exact call that reads it back.
        assert!(context.contains("sequences 8–8"), "{context}");
        assert!(context.contains(&format!("koko_thread_read {{\"thread_id\": \"{}\", \"before_seq\": 12}}", Uuid::nil())), "{context}");
        assert!(context.len() <= 1000);
        assert!(context.find(&items[0].1).unwrap() < context.find(&items[2].1).unwrap());
    }
    #[test]
    fn only_usage_quota_failures_offer_explicit_continue() {
        assert!(quota_failure("You've hit your usage limit, resets in 5 hours"));
        assert!(quota_failure("weekly quota exceeded"));
        assert!(!quota_failure("HTTP 429 service busy"));
        assert!(!quota_failure("authentication failed"));
    }
}
