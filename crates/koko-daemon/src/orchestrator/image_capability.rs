//! Stop image attachments before they reach a model that cannot see them
//! (issue #394).
//!
//! Capability is known per model when the harness reports it
//! (`ProviderModel::image_input`), and the user can override the report in
//! settings (`ProviderSettings::model_image_input`). Unknown capability
//! never blocks: only a model known to be text-only stops a send, and it
//! stops before the message is persisted or sent upstream, so the draft
//! survives a model switch and one retry sends it.
//!
//! The check sits in `send_with_id`, which direct, queued, scheduled and
//! steer-fallback sends all pass through, plus the live-steer path and
//! thread creation with a first message. A queued message that is held
//! stays at the head of its queue; `queue.list` reports why, and dispatch
//! retries it against the thread's current target, so switching to an
//! image-capable model (or declaring support) releases it without a resend.

use super::*;
use std::collections::BTreeMap;

/// `Problem.subject` of a send stopped because its model cannot see images
/// (`packages/koko-client/src/problems.ts`).
pub(crate) const MODEL_IMAGE_INPUT_SUBJECT: &str = "model_image_input";

/// A send stopped before anything was persisted: its model is known not to
/// accept image input. Typed so the RPC layer answers with a `Problem` the
/// client can word, and so the queue worker knows to hold, not drop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImageInputRefused {
    /// The model as the user knows it (display name when the catalog has one).
    pub model: String,
    /// Image attachment names, when the message named them.
    pub images: Vec<String>,
    /// How many image parts the message carries in total.
    pub image_count: usize,
    /// The message also carries non-image attachments, which are fine.
    pub mixed: bool,
}

impl ImageInputRefused {
    /// The explanation shown wherever the message waits.
    pub fn reason(&self) -> String {
        let what = match self.images.as_slice() {
            [only] if self.image_count == 1 => format!("{only} can't go to {}", self.model),
            _ if self.image_count == 1 => format!("This image can't go to {}", self.model),
            _ => format!("These {} images can't go to {}", self.image_count, self.model),
        };
        let rest = if self.mixed { " The rest of the message is fine." } else { "" };
        format!(
            "{what}: it can't see images.{rest} Switch to a model that can, remove the {}, or declare image support for {} in Settings › Agent providers › Image support.",
            if self.image_count == 1 { "image" } else { "images" },
            self.model
        )
    }
}

impl std::fmt::Display for ImageInputRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason())
    }
}

impl std::error::Error for ImageInputRefused {}

/// The image parts of a message: how many, their names when named, and
/// whether non-image attachments ride along.
pub(crate) fn image_parts(message: &UserMessage) -> (usize, Vec<String>, bool) {
    let mut count = 0;
    let mut names = Vec::new();
    let mut mixed = false;
    for part in &message.parts {
        match part {
            ContentPart::Image { .. } => count += 1,
            ContentPart::Media { media } if media.mime.starts_with("image/") => count += 1,
            ContentPart::Attachment { name, media_type, .. } if media_type.starts_with("image/") => {
                count += 1;
                if !name.trim().is_empty() {
                    names.push(name.clone());
                }
            }
            ContentPart::Attachment { .. } | ContentPart::Media { .. } => mixed = true,
            _ => {}
        }
    }
    (count, names, mixed)
}

/// Resolve image capability for one target: the user's declaration wins,
/// then the harness report for the resolved model, else unknown. Returns
/// the capability and the model's label for explanations.
pub(crate) fn resolve_image_input(
    overrides: &BTreeMap<String, bool>,
    status: Option<&ProviderStatus>,
    model: Option<&str>,
    configured_model: Option<&str>,
) -> (Option<bool>, String) {
    resolve_modality_input(overrides, status, model, configured_model, |row| row.image_input)
}

/// [`resolve_image_input`] for any modality a catalog row reports
/// (audio shares it, #412).
pub(crate) fn resolve_modality_input(
    overrides: &BTreeMap<String, bool>,
    status: Option<&ProviderStatus>,
    model: Option<&str>,
    configured_model: Option<&str>,
    reported: impl Fn(&ProviderModel) -> Option<bool>,
) -> (Option<bool>, String) {
    let default_row = status.and_then(|status| status.models.iter().find(|row| row.is_default));
    let selected = model
        .filter(|model| !model.trim().is_empty())
        .or_else(|| configured_model.filter(|model| !model.trim().is_empty()))
        .or_else(|| default_row.map(|row| row.id.as_str()));
    let row = selected.and_then(|selected| {
        status.and_then(|status| status.models.iter().find(|row| row.id == selected || row.resolved_id.as_deref() == Some(selected)))
    });
    let label = row
        .map(|row| row.display_name.clone())
        .filter(|name| !name.trim().is_empty())
        .or_else(|| selected.map(str::to_string))
        .or_else(|| status.map(|status| status.display_name.clone()))
        .unwrap_or_else(|| "this model".to_string());
    if let Some(selected) = selected
        && let Some(declared) = overrides.get(selected)
    {
        return (Some(*declared), label);
    }
    if let Some(resolved) = row.and_then(|row| row.resolved_id.as_deref())
        && let Some(declared) = overrides.get(resolved)
    {
        return (Some(*declared), label);
    }
    (row.and_then(reported), label)
}

impl Orchestrator {
    /// Image capability of a target on this machine, from the user's
    /// declaration or the cached catalog. The cached catalog describes the
    /// project's default account, so another account's model stays unknown
    /// unless the user declared it. Never probes: a send must not wait on
    /// discovery, and unknown never blocks.
    pub(crate) async fn image_capability(&self, project_id: ProjectId, target: &SessionTarget) -> (Option<bool>, String) {
        let settings = self.inner.settings.get();
        let provider = settings.providers.get(&target.provider.kind).cloned().unwrap_or_default();
        let configured = provider.model.as_deref();
        let project = match self.inner.store.project_get(project_id) {
            Ok(Some(project)) => project,
            _ => return resolve_image_input(&provider.model_image_input, None, target.model.as_deref(), configured),
        };
        if target.provider.instance != crate::provider_accounts::resolve(&provider, Some(&project.path), None) {
            return resolve_image_input(&provider.model_image_input, None, target.model.as_deref(), configured);
        }
        let statuses = self.cached_provider_statuses(project_id).await.ok().flatten();
        let status = statuses.as_ref().and_then(|statuses| statuses.iter().find(|status| status.kind == target.provider.kind));
        resolve_image_input(&provider.model_image_input, status, target.model.as_deref(), configured)
    }

    /// The refusal for sending `message` to `target`, when its images would
    /// reach a model known to be text-only.
    pub(crate) async fn image_refusal(
        &self,
        project_id: ProjectId,
        target: &SessionTarget,
        message: &UserMessage,
    ) -> Option<ImageInputRefused> {
        let (image_count, images, mixed) = image_parts(message);
        if image_count == 0 {
            return None;
        }
        let (capability, model) = self.image_capability(project_id, target).await;
        (capability == Some(false)).then_some(ImageInputRefused { model, images, image_count, mixed })
    }

    /// Why each queued message is held, for `queue.list`. A message is held
    /// only when neither its queued target nor the thread's current target
    /// can take its images or its audio, or when its target died since the
    /// pick (#496) and the current target cannot take it either: dispatch
    /// retries against the current target, so a model switch releases it.
    pub(crate) async fn queue_blocked(&self, messages: &[methods::QueuedMessage]) -> Vec<methods::QueueBlocked> {
        let mut blocked = Vec::new();
        for queued in messages {
            // A paused row already says why it waits; a blocked reason
            // beside it would repeat the wait in other words.
            if queued.paused {
                continue;
            }
            let Some(thread) = self.inner.store.thread_get(queued.thread_id).ok().flatten() else { continue };
            let queued_target = self
                .inner
                .store
                .meta_get(&format!("queue_target:{}", queued.id))
                .ok()
                .flatten()
                .and_then(|saved| serde_json::from_str::<SessionTarget>(&saved).ok());
            let current_target = self.thread_target(queued.thread_id).map(|state| state.target).ok();
            // A dead queued target holds the message with guidance, unless
            // the person already picked a live target dispatch can use. A
            // message queued before its target was withdrawn stays held
            // after a re-enable too (#720), with the same release.
            let held = match queued_target.clone().or_else(|| current_target.clone()) {
                Some(target) => match self.send_target_usable(&thread, &target).await {
                    Err(unavailable) => Some((target, unavailable)),
                    Ok(()) => self.queued_revoked(queued.id, &target).map(|unavailable| (target, unavailable)),
                },
                None => None,
            };
            if let Some((target, unavailable)) = held {
                let mut released = false;
                if let Some(current) = &current_target
                    && *current != target
                {
                    released = self.queued_revoked(queued.id, current).is_none() && self.send_target_usable(&thread, current).await.is_ok();
                }
                if !released {
                    blocked.push(methods::QueueBlocked { message_id: queued.id, reason: unavailable.guidance() });
                    continue;
                }
            }
            // Dispatch sends on the queued target, releasing to the current
            // target only within the same harness, so that is what can hold
            // or release the message here too.
            let dispatch = queued_target.clone().or_else(|| current_target.clone());
            let mut refusal = None;
            let mut released = false;
            for (target, is_dispatch) in [(dispatch, true), (current_target.clone(), false)] {
                let Some(target) = target else { continue };
                if !is_dispatch && Some(&target) == queued_target.as_ref() {
                    continue;
                }
                // A switch target also carries unanswered turns' attachments;
                // they hold the queued message the same way its own do.
                let carried = if target.provider != thread.provider
                    || self
                        .inner
                        .store
                        .meta_get(&format!("handoff_attachments:{}", thread.id))
                        .ok()
                        .flatten()
                        .is_some_and(|saved| !saved.is_empty())
                {
                    self.switch_carried_attachments(&thread, &target, &queued.message)
                } else {
                    Vec::new()
                };
                let effective = UserMessage { parts: queued.message.parts.iter().cloned().chain(carried).collect() };
                let held = match self.image_refusal(thread.project_id, &target, &effective).await {
                    Some(found) => Some(found.reason()),
                    None => self.audio_refusal(thread.project_id, &target, &effective).await.map(|found| found.reason()),
                };
                if is_dispatch {
                    refusal = held;
                } else if held.is_none()
                    && queued_target.as_ref().is_some_and(|queued| queued.provider.kind == target.provider.kind && *queued != target)
                {
                    released = true;
                }
            }
            if !released && let Some(reason) = refusal {
                blocked.push(methods::QueueBlocked { message_id: queued.id, reason });
            }
        }
        blocked
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, resolved: Option<&str>, image_input: Option<bool>, is_default: bool) -> ProviderModel {
        ProviderModel {
            id: id.into(),
            display_name: format!("Model {id}"),
            resolved_id: resolved.map(str::to_string),
            description: None,
            provider: None,
            efforts: Vec::new(),
            efforts_reported: false,
            default_effort: None,
            is_default,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input,
            audio_input: None,
        }
    }

    fn status(models: Vec<ProviderModel>) -> ProviderStatus {
        ProviderStatus {
            kind: ProviderKind::Pi,
            display_name: "Pi".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: Vec::new(),
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: false,
            supported_efforts: Vec::new(),
            models,
            instances: vec!["default".into()],
        }
    }

    #[test]
    fn unknown_capability_never_blocks_and_the_override_wins() {
        let catalog = status(vec![row("texty", Some("texty-1"), Some(false), false), row("mystery", None, None, true)]);
        let none = BTreeMap::new();
        assert_eq!(resolve_image_input(&none, Some(&catalog), Some("texty"), None).0, Some(false));
        assert_eq!(resolve_image_input(&none, Some(&catalog), Some("texty-1"), None).0, Some(false), "resolved id matches");
        assert_eq!(resolve_image_input(&none, Some(&catalog), Some("mystery"), None).0, None);
        assert_eq!(resolve_image_input(&none, Some(&catalog), None, None).0, None, "default row is unknown");
        assert_eq!(resolve_image_input(&none, None, Some("texty"), None).0, None, "no catalog, no block");
        assert_eq!(resolve_image_input(&none, Some(&catalog), Some("unlisted"), None).0, None);
        let declared = BTreeMap::from([("texty".to_string(), true)]);
        assert_eq!(resolve_image_input(&declared, Some(&catalog), Some("texty"), None).0, Some(true));
        let declared_resolved = BTreeMap::from([("texty-1".to_string(), true)]);
        assert_eq!(resolve_image_input(&declared_resolved, Some(&catalog), Some("texty"), None).0, Some(true));
        let declared_text_only = BTreeMap::from([("mystery".to_string(), false)]);
        assert_eq!(resolve_image_input(&declared_text_only, Some(&catalog), Some("mystery"), None).0, Some(false));
        assert_eq!(resolve_image_input(&none, Some(&catalog), None, Some("texty")).0, Some(false), "configured model");
        assert_eq!(resolve_image_input(&none, Some(&catalog), Some("texty"), None).1, "Model texty");
    }

    #[test]
    fn image_parts_counts_images_and_notices_other_attachments() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "look".into() },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "shot.png".into(),
                    media_type: "image/png".into(),
                    size: 3,
                    duration_ms: None,
                },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "notes.pdf".into(),
                    media_type: "application/pdf".into(),
                    size: 3,
                    duration_ms: None,
                },
                ContentPart::Image { media_type: "image/jpeg".into(), data: "AA==".into() },
            ],
        };
        let (count, names, mixed) = image_parts(&message);
        assert_eq!(count, 2);
        assert_eq!(names, ["shot.png"]);
        assert!(mixed);
        let refusal = ImageInputRefused { model: "Texty".into(), images: names, image_count: count, mixed };
        let reason = refusal.reason();
        assert!(reason.contains("These 2 images can't go to Texty"), "{reason}");
        assert!(reason.contains("The rest of the message is fine."), "{reason}");
        assert!(reason.contains("Image support"), "{reason}");
    }
}
