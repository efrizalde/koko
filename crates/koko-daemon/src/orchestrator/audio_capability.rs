//! Send audio attachments to models that accept audio (issue #412).
//!
//! Capability is known per model when the harness reports it
//! (`ProviderModel::audio_input`), and the user can override the report in
//! settings (`ProviderSettings::model_audio_input`), mirroring images
//! (#394). A model known not to accept audio stops the send before
//! anything is persisted, naming the file. Unknown capability never
//! blocks and never guesses: the attachment travels as a named file
//! reference the agent can read, and the provider copy says so, so the
//! fallback is visible rather than silent. Native audio goes only to a
//! model that advertises audio input through an engine that can carry
//! it, in a format the file's own header confirms, within
//! [`MAX_NATIVE_AUDIO_BYTES`]; anything else falls back the same visible
//! way. A video file is never sent as audio: an audio-only WebM is
//! recognised by its track codecs, and a WebM with a video track is not
//! audio at all.

use super::*;
#[cfg(test)]
use std::collections::BTreeMap;

/// `Problem.subject` of a send stopped because its model cannot hear
/// audio (`packages/koko-client/src/problems.ts`).
pub(crate) const MODEL_AUDIO_INPUT_SUBJECT: &str = "model_audio_input";

/// The most audio sent natively in one attachment. Larger recordings
/// (uploads allow 50 MB) travel as a file reference instead, named in
/// the provider copy.
pub(crate) const MAX_NATIVE_AUDIO_BYTES: u64 = 25 * 1024 * 1024;

/// A send stopped before anything was persisted: its model is known not
/// to accept audio input. Typed so the RPC layer answers with a
/// `Problem` the client can word, and so the queue worker knows to
/// hold, not drop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AudioInputRefused {
    /// The model as the user knows it (display name when the catalog has one).
    pub model: String,
    /// Audio attachment names, when the message named them.
    pub files: Vec<String>,
    /// How many audio parts the message carries in total.
    pub audio_count: usize,
    /// The message also carries other attachments, which are fine.
    pub mixed: bool,
}

impl AudioInputRefused {
    /// The explanation shown wherever the message waits.
    pub fn reason(&self) -> String {
        let what = match self.files.as_slice() {
            [only] if self.audio_count == 1 => format!("{only} can't go to {}", self.model),
            _ if self.audio_count == 1 => format!("This recording can't go to {}", self.model),
            _ => format!("These {} recordings can't go to {}", self.audio_count, self.model),
        };
        let rest = if self.mixed { " The rest of the message is fine." } else { "" };
        format!(
            "{what}: it can't hear audio.{rest} Switch to a model that can, remove the {}, or declare audio support for {} in Settings › Agent providers › Audio support.",
            if self.audio_count == 1 { "recording" } else { "recordings" },
            self.model
        )
    }
}

impl std::fmt::Display for AudioInputRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason())
    }
}

impl std::error::Error for AudioInputRefused {}

/// Whether an attachment claims to be audio by media type or by a name
/// whose extension is unambiguously audio. WebM is ambiguous (it is a
/// video container until its tracks say otherwise), so a `.webm` name
/// alone never counts; the upload route sniffs the content and stores
/// `audio/webm` for an audio-only file.
pub(crate) fn claims_audio(name: &str, media_type: &str) -> bool {
    if media_type.starts_with("audio/") {
        return true;
    }
    let ext = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    matches!(ext.as_str(), "wav" | "mp3" | "m4a" | "ogg" | "opus" | "flac") && name.contains('.')
}

/// The audio parts of a message: how many, their names when named, and
/// whether other attachments ride along.
pub(crate) fn audio_parts(message: &UserMessage) -> (usize, Vec<String>, bool) {
    let mut count = 0;
    let mut names = Vec::new();
    let mut mixed = false;
    for part in &message.parts {
        match part {
            ContentPart::Audio { name, .. } => {
                count += 1;
                if let Some(name) = name.as_deref().filter(|name| !name.trim().is_empty()) {
                    names.push(name.to_string());
                }
            }
            ContentPart::Attachment { name, media_type, .. } if claims_audio(name, media_type) => {
                count += 1;
                if !name.trim().is_empty() {
                    names.push(name.clone());
                }
            }
            ContentPart::Attachment { .. } | ContentPart::Media { .. } | ContentPart::Image { .. } => mixed = true,
            _ => {}
        }
    }
    (count, names, mixed)
}

/// One audio format confirmed from a file's own header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AudioFormat {
    pub media_type: &'static str,
    /// Playing time read from the header, when the header carries it.
    pub duration_ms: Option<u64>,
}

/// The audio format `head` (the file's first bytes; a few dozen KiB is
/// plenty) confirms, or `None` when it confirms none. Content decides
/// where the extension is ambiguous: an audio-only WebM is audio, a
/// WebM with a video track is not, whatever either is named.
pub(crate) fn sniff_audio(head: &[u8]) -> Option<AudioFormat> {
    let format = |media_type, duration_ms| Some(AudioFormat { media_type, duration_ms });
    if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        return format("audio/wav", wav_duration_ms(head));
    }
    if head.starts_with(b"ID3") || (head.len() >= 2 && head[0] == 0xff && head[1] & 0xe0 == 0xe0 && head[1] & 0x06 != 0) {
        return format("audio/mpeg", None);
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" && matches!(&head[8..12], b"M4A " | b"M4B " | b"F4A " | b"F4B ") {
        return format("audio/mp4", None);
    }
    if head.starts_with(b"fLaC") {
        return format("audio/flac", None);
    }
    if head.starts_with(b"OggS") && (contains(head, b"OpusHead") || contains(head, b"\x01vorbis")) {
        return format("audio/ogg", None);
    }
    if head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && contains(head, b"webm") {
        let video = [b"V_VP8".as_slice(), b"V_VP9", b"V_AV1", b"V_MPEG4"].iter().any(|codec| contains(head, codec));
        let audio = contains(head, b"A_OPUS") || contains(head, b"A_VORBIS");
        if audio && !video {
            return format("audio/webm", None);
        }
    }
    None
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|window| window == needle)
}

/// A WAV's playing time from its `fmt ` byte rate and `data` size, when
/// both chunks sit in `head`. A `data` size of `u32::MAX` is a streaming
/// placeholder, not a length.
fn wav_duration_ms(head: &[u8]) -> Option<u64> {
    let mut byte_rate = None;
    let mut data_bytes = None;
    let mut at = 12usize;
    while at + 8 <= head.len() {
        let id = &head[at..at + 4];
        let size = u32::from_le_bytes(head[at + 4..at + 8].try_into().ok()?) as usize;
        let body = at + 8;
        match id {
            b"fmt " if body + 12 <= head.len() => {
                byte_rate = Some(u32::from_le_bytes(head[body + 8..body + 12].try_into().ok()?) as u64);
            }
            b"data" => {
                if size != u32::MAX as usize {
                    data_bytes = Some(size as u64);
                }
                break;
            }
            _ => {}
        }
        at = body.checked_add(size + (size % 2))?;
    }
    let (byte_rate, data_bytes) = (byte_rate?, data_bytes?);
    (byte_rate > 0).then(|| data_bytes * 1000 / byte_rate)
}

/// Whether this engine can carry native audio to its model today.
/// ACP agents take an audio content block, and OpenCode takes an audio
/// file part; the other harnesses have no audio input to offer, so
/// their audio travels as a file reference even for an audio-capable
/// model, and the provider copy says why.
pub(crate) fn engine_carries_audio(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::Opencode | ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::GrokBuild | ProviderKind::Acp)
}

/// How one message's audio attachments reach the provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AudioDelivery {
    /// Inline as native audio input, in the original format.
    Native,
    /// As a named file reference, with this reason in the provider copy.
    FileReference(&'static str),
}

impl Orchestrator {
    /// Audio capability of a target on this machine, from the user's
    /// declaration or the cached catalog, resolved exactly like image
    /// capability. Never probes; unknown falls back, never blocks.
    pub(crate) async fn audio_capability(&self, project_id: ProjectId, target: &SessionTarget) -> (Option<bool>, String) {
        let settings = self.inner.settings.get();
        let provider = settings.providers.get(&target.provider.kind).cloned().unwrap_or_default();
        let configured = provider.model.as_deref();
        let project = match self.inner.store.project_get(project_id) {
            Ok(Some(project)) => project,
            _ => {
                return image_capability::resolve_modality_input(
                    &provider.model_audio_input,
                    None,
                    target.model.as_deref(),
                    configured,
                    |row| row.audio_input,
                );
            }
        };
        if target.provider.instance != crate::provider_accounts::resolve(&provider, Some(&project.path), None) {
            return image_capability::resolve_modality_input(
                &provider.model_audio_input,
                None,
                target.model.as_deref(),
                configured,
                |row| row.audio_input,
            );
        }
        let statuses = self.cached_provider_statuses(project_id).await.ok().flatten();
        let status = statuses.as_ref().and_then(|statuses| statuses.iter().find(|status| status.kind == target.provider.kind));
        image_capability::resolve_modality_input(&provider.model_audio_input, status, target.model.as_deref(), configured, |row| {
            row.audio_input
        })
    }

    /// The refusal for sending `message` to `target`, when its audio
    /// would reach a model known not to accept audio.
    pub(crate) async fn audio_refusal(
        &self,
        project_id: ProjectId,
        target: &SessionTarget,
        message: &UserMessage,
    ) -> Option<AudioInputRefused> {
        let (audio_count, files, mixed) = audio_parts(message);
        if audio_count == 0 {
            return None;
        }
        let (capability, model) = self.audio_capability(project_id, target).await;
        (capability == Some(false)).then_some(AudioInputRefused { model, files, audio_count, mixed })
    }

    /// How `thread`'s audio attachments are delivered: natively only
    /// when the model advertises audio and the engine carries it.
    pub(crate) async fn audio_delivery(&self, thread: &Thread) -> AudioDelivery {
        let target = SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: thread.effort.clone() };
        let (capability, _) = self.audio_capability(thread.project_id, &target).await;
        match capability {
            Some(true) if engine_carries_audio(thread.provider.kind) => AudioDelivery::Native,
            Some(true) => AudioDelivery::FileReference("this agent cannot pass audio to its model"),
            Some(false) => AudioDelivery::FileReference("the model does not accept audio"),
            None => AudioDelivery::FileReference("the model has not said it accepts audio"),
        }
    }
}

/// Resolve audio capability from an override map and a catalog row.
#[cfg(test)]
pub(crate) fn resolve_audio_input(
    overrides: &BTreeMap<String, bool>,
    status: Option<&ProviderStatus>,
    model: Option<&str>,
    configured_model: Option<&str>,
) -> (Option<bool>, String) {
    image_capability::resolve_modality_input(overrides, status, model, configured_model, |row| row.audio_input)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(byte_rate: u32, data_bytes: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&16_000u32.to_le_bytes());
        bytes.extend_from_slice(&byte_rate.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_bytes.to_le_bytes());
        bytes
    }

    #[test]
    fn sniffing_reads_each_format_from_content() {
        assert_eq!(sniff_audio(&wav(32_000, 64_000)).map(|f| f.media_type), Some("audio/wav"));
        assert_eq!(sniff_audio(&wav(32_000, 64_000)).and_then(|f| f.duration_ms), Some(2000));
        assert_eq!(sniff_audio(b"ID3\x04\0\0\0\0\0\0").map(|f| f.media_type), Some("audio/mpeg"));
        assert_eq!(sniff_audio(&[0xff, 0xfb, 0x90, 0x00]).map(|f| f.media_type), Some("audio/mpeg"));
        assert_eq!(sniff_audio(b"\0\0\0\x18ftypM4A \0\0\0\0").map(|f| f.media_type), Some("audio/mp4"));
        assert_eq!(sniff_audio(b"OggS\0\x02\0\0\0\0OpusHead\x01").map(|f| f.media_type), Some("audio/ogg"));
        assert_eq!(sniff_audio(b"fLaC\0\0\0\x22").map(|f| f.media_type), Some("audio/flac"));
        assert!(claims_audio("take.FLAC", "application/octet-stream"), "a flac name is unambiguously audio");
        assert_eq!(sniff_audio(b"OggS\0\x02\0\0\0\0\x01vorbis").map(|f| f.media_type), Some("audio/ogg"));
        // A video MP4 brand and a plain text file are not audio.
        assert_eq!(sniff_audio(b"\0\0\0\x18ftypisom\0\0\0\0"), None);
        assert_eq!(sniff_audio(b"hello, this is a note"), None);
        assert_eq!(sniff_audio(&[]), None);
    }

    #[test]
    fn a_webm_is_audio_only_when_its_tracks_are() {
        let mut audio_only = vec![0x1a, 0x45, 0xdf, 0xa3];
        audio_only.extend_from_slice(b"\x42\x82\x84webm\x86\x86A_OPUS");
        assert_eq!(sniff_audio(&audio_only).map(|f| f.media_type), Some("audio/webm"));
        let mut with_video = audio_only.clone();
        with_video.extend_from_slice(b"\x86\x85V_VP9");
        assert_eq!(sniff_audio(&with_video), None, "a video file is never sent as audio");
        let mut video_only = vec![0x1a, 0x45, 0xdf, 0xa3];
        video_only.extend_from_slice(b"\x42\x82\x84webm\x86\x85V_VP9");
        assert_eq!(sniff_audio(&video_only), None);
    }

    #[test]
    fn audio_parts_counts_recordings_and_notices_other_attachments() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "listen".into() },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "note.m4a".into(),
                    media_type: "application/octet-stream".into(),
                    size: 3,
                    duration_ms: None,
                },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "clip.webm".into(),
                    media_type: "video/webm".into(),
                    size: 3,
                    duration_ms: None,
                },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "voice.webm".into(),
                    media_type: "audio/webm".into(),
                    size: 3,
                    duration_ms: Some(1500),
                },
            ],
        };
        let (count, names, mixed) = audio_parts(&message);
        assert_eq!(count, 2, "an ambiguous .webm name alone is not audio");
        assert_eq!(names, ["note.m4a", "voice.webm"]);
        assert!(mixed);
        let refusal = AudioInputRefused { model: "Deaf".into(), files: names, audio_count: count, mixed };
        let reason = refusal.reason();
        assert!(reason.contains("These 2 recordings can't go to Deaf"), "{reason}");
        assert!(reason.contains("Audio support"), "{reason}");
    }

    #[test]
    fn unknown_capability_never_blocks_and_the_override_wins() {
        let row = |id: &str, audio_input: Option<bool>| ProviderModel {
            id: id.into(),
            display_name: format!("Model {id}"),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: Vec::new(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input: None,
            audio_input,
        };
        let catalog = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: Vec::new(),
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: false,
            supported_efforts: Vec::new(),
            models: vec![row("hearing", Some(true)), row("deaf", Some(false)), row("mystery", None)],
            instances: vec!["default".into()],
        };
        let none = BTreeMap::new();
        assert_eq!(resolve_audio_input(&none, Some(&catalog), Some("hearing"), None).0, Some(true));
        assert_eq!(resolve_audio_input(&none, Some(&catalog), Some("deaf"), None).0, Some(false));
        assert_eq!(resolve_audio_input(&none, Some(&catalog), Some("mystery"), None).0, None);
        assert_eq!(resolve_audio_input(&none, None, Some("deaf"), None).0, None, "no catalog, no block");
        let declared = BTreeMap::from([("deaf".to_string(), true)]);
        assert_eq!(resolve_audio_input(&declared, Some(&catalog), Some("deaf"), None).0, Some(true));
    }

    #[test]
    fn only_engines_with_an_audio_input_carry_it_natively() {
        assert!(engine_carries_audio(ProviderKind::Opencode));
        assert!(engine_carries_audio(ProviderKind::Acp));
        assert!(engine_carries_audio(ProviderKind::Cursor));
        assert!(!engine_carries_audio(ProviderKind::ClaudeCode));
        assert!(!engine_carries_audio(ProviderKind::Codex));
        assert!(!engine_carries_audio(ProviderKind::Pi));
    }
}
