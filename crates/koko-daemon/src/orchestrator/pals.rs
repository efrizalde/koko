// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals work that needs threads (#248): the canonical conversation, lifecycle
//! actions and deletion. Ported from the upstream `botCanonicalSessionEnsure.ts` and
//! `botLifecycleCore.ts`.

use anyhow::{Result, anyhow};
use koko_protocol::methods::ThreadsCreateParams;
use koko_protocol::{
    PalChannelGuestAccess, PalId, PalLifecycleAction, PalModel, PalStatus, PalsDeleteParams, PalsOpenResult, PermissionMode,
    ProviderInstance, SessionTarget, ThreadId, ThreadStatus,
};

use super::Orchestrator;
use crate::pals::{LinkRole, PalError, PalService};

/// A Pal with no chosen model never runs: nothing falls back to a default,
/// which could be a far costlier model than the person would pick.
#[derive(Debug, thiserror::Error)]
#[error("Choose a model for {0} before it can answer. Open its model setting, then send again.")]
pub(crate) struct PalNeedsModel(pub(crate) String);

/// The agent and model the person chose. A group chat's own pick for the Pal
/// wins over the Pal's, but never stands in for a Pal that has none.
pub(super) fn chosen_target(own: &PalModel, group: Option<&PalModel>) -> Option<SessionTarget> {
    let named = |model: &Option<String>| model.clone().filter(|model| !model.trim().is_empty());
    let provider = own.provider.clone()?;
    let model = named(&own.model)?;
    if let Some(pick) = group
        && let Some(picked) = named(&pick.model)
    {
        return Some(SessionTarget {
            provider: pick.provider.clone().unwrap_or(provider),
            model: Some(picked),
            effort: pick.effort.clone(),
        });
    }
    let effort = group.filter(|pick| pick.provider.is_none()).and_then(|pick| pick.effort.clone()).or_else(|| own.effort.clone());
    Some(SessionTarget { provider, model: Some(model), effort })
}

/// What a chat-app lane guests write in may do: the connection's guest access decides.
pub(super) fn guest_permission(access: PalChannelGuestAccess) -> PermissionMode {
    match access {
        PalChannelGuestAccess::AskOwner => PermissionMode::Supervised,
        PalChannelGuestAccess::Auto => PermissionMode::Auto,
        PalChannelGuestAccess::SameAsOwner => PermissionMode::FullAccess,
    }
}

impl Orchestrator {
    pub(crate) fn pals(&self) -> &PalService {
        &self.inner.pals
    }

    /// What a Pal's conversation runs, whatever the thread was opened with.
    /// `None`: not a Pal's conversation.
    pub(super) fn pal_target(&self, thread_id: ThreadId) -> Option<Result<SessionTarget, PalNeedsModel>> {
        let (pal_id, _) = self.inner.pals.link_of(thread_id)?;
        let pal = match self.inner.pals.get(pal_id) {
            Ok(pal) => pal,
            Err(error) => {
                tracing::warn!(%pal_id, %thread_id, %error, "could not read a Pal's model");
                return Some(Err(PalNeedsModel("this Pal".into())));
            }
        };
        let group =
            self.inner.pals.group_of_lane(thread_id).and_then(|group| {
                group.members.into_iter().find(|member| member.pal_id == pal_id).and_then(|member| member.settings.model)
            });
        Some(
            chosen_target(&pal.profile.capabilities.model, group.as_ref()).ok_or_else(|| PalNeedsModel(pal.profile.name.trim().to_owned())),
        )
    }

    /// The permission mode a Pal's conversation runs in, whatever it was stored with: Full
    /// access, or the connection's guest access where guests write. `None`: not a Pal's
    /// conversation, or a chat-app lane whose connection cannot be read (it keeps its mode).
    pub(super) fn pal_permission(&self, thread_id: ThreadId) -> Option<PermissionMode> {
        let (_, role) = self.inner.pals.link_of(thread_id)?;
        if role != LinkRole::Channel {
            return Some(PermissionMode::FullAccess);
        }
        let lane = self.inner.pals.channel_lane_of_thread(thread_id)?;
        if !lane.shared {
            return Some(PermissionMode::FullAccess);
        }
        match self.inner.pals.channel_row(lane.channel_id) {
            Ok(row) => Some(guest_permission(row.guest_access)),
            Err(error) => {
                tracing::warn!(%thread_id, %error, "could not read a chat connection's guest access");
                None
            }
        }
    }

    /// Refuse to start work in a Pal's conversation while its Pal has no model.
    pub(super) fn ensure_pal_model(&self, thread_id: ThreadId) -> Result<(), PalNeedsModel> {
        match self.pal_target(thread_id) {
            Some(target) => target.map(|_| ()),
            None => Ok(()),
        }
    }

    /// The same check before a conversation is made for a Pal.
    pub(super) fn ensure_pal_has_model(&self, pal_id: PalId) -> Result<()> {
        let pal = self.inner.pals.get(pal_id)?;
        chosen_target(&pal.profile.capabilities.model, None).ok_or_else(|| PalNeedsModel(pal.profile.name.trim().to_owned()))?;
        Ok(())
    }

    /// Queued messages held for a model may go now.
    pub(crate) fn pal_model_changed(&self) {
        self.inner.queue_wakeup.notify_one();
    }

    /// The Pal's canonical conversation, created in free chat when it has none (or its
    /// thread was archived or deleted). One create at a time per daemon.
    pub(crate) async fn pal_open(&self, pal_id: PalId) -> Result<PalsOpenResult> {
        let _guard = self.inner.pal_opens.lock().await;
        let pal = self.inner.pals.get(pal_id)?;
        if let Some(thread_id) = pal.canonical_thread_id
            && let Some(thread) = self.inner.store.thread_get(thread_id)?
            && thread.status != ThreadStatus::Archived
        {
            // A chat stored with a stricter mode shows the mode it runs in. Its next message
            // applies it too, so a failure here never keeps the chat from opening.
            if thread.permission_mode != PermissionMode::FullAccess {
                let params = serde_json::from_value(serde_json::json!({
                    "thread_id": thread_id,
                    "permission_mode": PermissionMode::FullAccess,
                }))?;
                if let Err(error) = Box::pin(self.update_session_fields(params)).await {
                    tracing::warn!(%pal_id, %thread_id, %error, "could not give a Pal's conversation Full access yet");
                }
            }
            return Ok(PalsOpenResult { pal, thread_id });
        }
        let model = self.inner.pals.capabilities(pal_id)?.model;
        let settings = self.inner.settings.get();
        let provider = model.provider.unwrap_or_else(|| ProviderInstance::default_for(settings.default_provider));
        // Every other field takes its default, as a client's bare create would.
        let params: ThreadsCreateParams = serde_json::from_value(serde_json::json!({
            "provider": provider,
            "model": model.model,
            "effort": model.effort,
            "permission_mode": PermissionMode::FullAccess,
            "title": pal.profile.name,
        }))?;
        let thread = match self.create_thread(params).await {
            Ok(thread) => thread,
            Err(error) => {
                self.inner.pals.set_attention(pal_id, Some(&error.to_string()));
                return Err(error);
            }
        };
        if pal.attention.is_some() {
            self.inner.pals.set_attention(pal_id, None);
        }
        if let Some(old) = pal.canonical_thread_id {
            self.inner.pals.unlink(old)?;
        }
        self.inner.pals.link(pal_id, thread.id, LinkRole::Canonical)?;
        self.inner.pals.record_event(pal_id, "canonical_created", Some(&thread.id.to_string()));
        Ok(PalsOpenResult { pal: self.inner.pals.get(pal_id)?, thread_id: thread.id })
    }

    /// Pause holds new turns (the running one stops); restart closes the session so the
    /// next turn starts from the current profile.
    pub(crate) async fn pal_lifecycle(&self, pal_id: PalId, action: PalLifecycleAction) -> Result<koko_protocol::Pal> {
        let pal = self.inner.pals.get(pal_id)?;
        match action {
            PalLifecycleAction::Pause => {
                let pal = self.inner.pals.set_status(pal_id, PalStatus::Paused)?;
                for thread_id in &pal.thread_ids {
                    if let Some(thread) = self.inner.store.thread_get(*thread_id)?
                        && matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
                        && let Err(error) = self.stop_thread(*thread_id, "the user paused this Pal").await
                    {
                        tracing::warn!(%pal_id, %thread_id, %error, "could not stop a paused Pal's turn");
                    }
                }
                Ok(pal)
            }
            PalLifecycleAction::Resume => Ok(self.inner.pals.set_status(pal_id, PalStatus::Active)?),
            PalLifecycleAction::Restart => {
                if let Some(thread_id) = pal.canonical_thread_id
                    && let Err(error) = self.release_session(thread_id).await
                {
                    // Nothing running is already a fresh start; real work in progress is the user's to stop first.
                    if !error.to_string().contains("no live agent process") {
                        return Err(error);
                    }
                }
                self.inner.pals.record_event(pal_id, "restarted", None);
                if pal.status == PalStatus::Error {
                    return Ok(self.inner.pals.set_status(pal_id, PalStatus::Active)?);
                }
                Ok(self.inner.pals.get(pal_id)?)
            }
        }
    }

    /// Delete a Pal: its conversations (or keep them as ordinary chats), memory and folder.
    pub(crate) async fn pal_delete(&self, params: PalsDeleteParams) -> Result<()> {
        if !params.confirm {
            return Err(PalError::Invalid("Confirm to delete this Pal.".into()).into());
        }
        let pal = self.inner.pals.get(params.pal_id)?;
        self.inner.pals.set_status(pal.id, PalStatus::Deleting)?;
        for (thread_id, _) in self.inner.pals.threads(pal.id)? {
            self.inner.pals.unlink(thread_id)?;
            if params.keep_threads {
                continue;
            }
            if self.inner.store.thread_get(thread_id)?.is_some()
                && let Err(error) = self.delete_thread(thread_id).await
            {
                tracing::warn!(pal_id = %pal.id, %thread_id, %error, "could not delete a Pal's conversation; it stays as a chat");
            }
        }
        self.inner.pals.forget(pal.id)?;
        Ok(())
    }

    /// Whether `thread_id` belongs to a paused Pal, whose new turns wait for Resume.
    pub(crate) fn pal_paused(&self, thread_id: ThreadId) -> bool {
        self.inner.pals.link_of(thread_id).is_some_and(|(pal_id, _)| self.inner.pals.status(pal_id) == Some(PalStatus::Paused))
    }

    /// Refuse a new message to a paused Pal's conversation.
    pub(crate) fn ensure_pal_awake(&self, thread_id: ThreadId) -> Result<()> {
        if self.pal_paused(thread_id) {
            return Err(anyhow!("This Pal is paused. Resume it to continue the conversation."));
        }
        Ok(())
    }
}
