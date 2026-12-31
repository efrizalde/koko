//! Koko Pals (#248): long-lived named agents with a soul, durable memory and one
//! continuous conversation.
//!
//! A Pal is daemon-owned state. Its profile (name, description, avatar, soul, what
//! it knows about the user, an optional system prompt and its capabilities) is
//! stored as immutable versions; every content change makes a new version and a
//! write must name the version it started from. Each Pal also has a folder on its
//! home machine (`SOUL.md`, `memories/USER.md`, `system_prompt.md`, `config.json`,
//! `memories/`, `skills/`, `workspace/`) that the user may edit by hand; a changed
//! file becomes a new version the next time the Pal's session starts.
//!
//! Memory (`memory.*`) is plain Markdown entries with a derived index: an
//! account-level "About you" scope shared by every Pal, and one private scope
//! per Pal. The methods are in `methods.rs`.
//!
//! The behavior follows an upstream companion implementation (Apache-2.0);
//! see `THIRD_PARTY_NOTICES.md`.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{ProviderInstance, ThreadId};

pub type PalId = uuid::Uuid;

/// Prefix used in composer mention links/paths for tagging a Pal in a regular thread.
pub const PAL_MENTION_PREFIX: &str = "koko://pal/";

/// Parse a Pal mention URI (`koko://pal/<uuid>`) into its [`PalId`].
pub fn parse_pal_mention_path(path: &str) -> Option<PalId> {
    let id = path.strip_prefix(PAL_MENTION_PREFIX)?;
    uuid::Uuid::parse_str(id).ok()
}

/// Notification sent to every orchestration reader after a Pal changed, was
/// created or was deleted. Clients re-read `pals.list`.
pub const PALS_CHANGED_NOTIFICATION: &str = "pals.changed";

/// Longest display name, in characters.
pub const PAL_NAME_MAX_CHARS: usize = 200;
/// Longest self-introduction, in characters.
pub const PAL_DESCRIPTION_MAX_CHARS: usize = 2_000;
/// Longest soul (`SOUL.md`), in characters.
pub const PAL_SOUL_MAX_CHARS: usize = 12_000;
/// Longest "what you know about me" (`memories/USER.md`), in characters.
pub const PAL_USER_CONTEXT_MAX_CHARS: usize = 12_000;
/// Longest system prompt override (`system_prompt.md`), in characters.
pub const PAL_SYSTEM_PROMPT_MAX_CHARS: usize = 12_000;
/// Largest uploaded avatar image, in bytes.
pub const PAL_AVATAR_MAX_BYTES: usize = 5 * 1024 * 1024;

/// Where a Pal is in its life.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalStatus {
    #[default]
    Active,
    /// The user paused it: new turns and routines wait until it resumes.
    Paused,
    /// Its last start failed; `attention` says why.
    Error,
    Archived,
    Deleting,
}

/// How a Pal looks in lists and its chat header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PalAvatar {
    /// One of the shipped portraits, by id.
    Preset { id: String },
    /// A single emoji grapheme.
    Emoji { emoji: String },
    /// An uploaded image kept in the Pal's folder. `revision` changes with every
    /// upload; read the bytes with `pals.avatar.get`.
    Image { revision: u32 },
}

impl Default for PalAvatar {
    fn default() -> Self {
        PalAvatar::Emoji { emoji: "\u{1F642}".into() }
    }
}

/// The model a Pal runs on. Absent fields fall back to the app default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderInstance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// What a Pal may do. Every switch is read again at the start of each session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalCapabilities {
    /// The Pal keeps and reads its own long-term memory.
    #[serde(default = "yes")]
    pub memory: bool,
    /// The Pal may start ordinary tasks and message other Pals.
    #[serde(default = "yes")]
    pub tasks: bool,
    /// The Pal may create schedules (routines) for itself.
    #[serde(default = "yes")]
    pub automations: bool,
    /// The Pal may save methods as its own skills when asked.
    #[serde(default = "yes")]
    pub own_skills: bool,
    /// The Pal may use the browser tools, while browser use is on in settings.
    #[serde(default = "yes")]
    pub browser: bool,
    #[serde(default)]
    pub model: PalModel,
}

fn yes() -> bool {
    true
}

impl Default for PalCapabilities {
    fn default() -> Self {
        Self { memory: true, tasks: true, automations: true, own_skills: true, browser: true, model: PalModel::default() }
    }
}

/// The versioned part of a Pal: everything that shapes who it is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalProfile {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub avatar: PalAvatar,
    /// Hue for the avatar ring and accents, 0 to 359.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    /// The soul: identity, personality, role and manner (`SOUL.md`).
    #[serde(default)]
    pub soul: String,
    /// What the Pal knows about the user (`memories/USER.md`).
    #[serde(default)]
    pub user_context: String,
    /// Advanced: extra instructions appended after Koko's guidance (`system_prompt.md`).
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub capabilities: PalCapabilities,
}

/// Why a Pal needs the user, when it does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalAttention {
    pub reason: PalAttentionReason,
    pub message: String,
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalAttentionReason {
    Blocked,
    MissingConfig,
    Auth,
    Quota,
}

/// A Pal as clients see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Pal {
    pub id: PalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heartbeat: Option<PalHeartbeat>,
    pub profile: PalProfile,
    /// The current profile version; name it as `expected_version` when updating.
    pub version: u32,
    pub status: PalStatus,
    /// Riri, the first Pal: Koko creates her once, on first use. It cannot be duplicated; deleting it
    /// is final, and the same starting point stays available as a preset.
    #[serde(default)]
    pub built_in: bool,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub pinned: bool,
    /// The Pal's one continuous conversation. Absent until it is first opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_thread_id: Option<ThreadId>,
    /// Every thread linked to this Pal (canonical, history, side threads, routines,
    /// tasks it started). Clients keep these out of the ordinary chat list.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_ids: Vec<ThreadId>,
    /// The hidden conversation its nightly learning review runs in (one of `thread_ids`).
    /// Clients leave it out of the Pal's marks: a night's review is not news for the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_thread_id: Option<ThreadId>,
    /// Consultation lane threads created when this Pal is tagged in regular threads.
    /// Also listed in `thread_ids` (so ordinary sidebars hide them), but excluded from
    /// the Pal's personal conversation history and marks.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub consultation_thread_ids: Vec<ThreadId>,
    /// The Pal's folder on its home machine.
    pub home_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention: Option<PalAttention>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<DateTime<Utc>>,
}

/// A starting point offered when creating a Pal. Picking one fills only the fields
/// the user has not changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPreset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub avatar: PalAvatar,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    pub soul: String,
}

/// Payload of [`PALS_CHANGED_NOTIFICATION`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsChangedNotification {
    /// The Pal that changed; absent when several did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pal_id: Option<PalId>,
    /// True when the Pal was deleted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsListResult {
    /// Pinned first, then by last activity, newest first.
    pub pals: Vec<Pal>,
    pub presets: Vec<PalPreset>,
    /// Pending tagged replies, scoped to source projects the caller can read.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_consultations: Vec<ActivePalConsultation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ActivePalConsultation {
    pub pal_id: PalId,
    pub consultation_id: uuid::Uuid,
    pub thread_id: ThreadId,
    pub source_message_id: crate::MessageId,
    pub source_seq: crate::EventSeq,
    pub title: String,
    pub queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_request: Option<crate::PendingRequestKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_request_id: Option<String>,
    /// Only an unanswered async question remains. There is no run to stop.
    #[serde(default)]
    pub finished: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<PalConsultationToolActivity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalIdParams {
    pub pal_id: PalId,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsCreateParams {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<PalAvatar>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    /// Empty generates a soul from the name and description.
    #[serde(default)]
    pub soul: String,
    #[serde(default)]
    pub user_context: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<PalCapabilities>,
    /// Apply a draft from `pals.drafts.create`: its soul when `soul` is empty, and its
    /// skills written into the new Pal's `skills/` folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
}

/// Changes to a Pal's profile. Absent fields stay as they are; any change makes a
/// new version. Refused with a conflict when `expected_version` is not current.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsUpdateParams {
    pub pal_id: PalId,
    pub expected_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<PalAvatar>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<PalCapabilities>,
}

/// List flags that never make a new version.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsSetFlagsParams {
    pub pal_id: PalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalLifecycleAction {
    /// Stop the running turn and hold new turns and routines.
    Pause,
    Resume,
    /// Close the Pal's session so the next turn starts fresh from its current profile.
    Restart,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsLifecycleParams {
    pub pal_id: PalId,
    pub action: PalLifecycleAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsDeleteParams {
    pub pal_id: PalId,
    /// Must be true: deleting removes the Pal, its folder, its memory and its routines.
    pub confirm: bool,
    /// Keep the conversation threads as ordinary chats instead of deleting them.
    #[serde(default)]
    pub keep_threads: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsOpenResult {
    pub pal: Pal,
    /// The canonical conversation, created when the Pal had none.
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsAvatarSetParams {
    pub pal_id: PalId,
    pub expected_version: u32,
    /// `image/png`, `image/jpeg` or `image/webp`.
    pub mime: String,
    /// Standard base64, at most [`PAL_AVATAR_MAX_BYTES`] once decoded. Crop on the client.
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalAvatarImage {
    pub mime: String,
    pub data_base64: String,
    pub revision: u32,
}

/// Where a version came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalVersionSource {
    Create,
    Edit,
    /// The user edited `SOUL.md` or `memories/USER.md` in the Pal's folder.
    Folder,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalVersionSummary {
    pub version: u32,
    pub source: PalVersionSource,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalVersionsResult {
    /// Newest first.
    pub versions: Vec<PalVersionSummary>,
}

// ---- memory ----

/// Notification sent after a memory entry changed, from a tool or from the user.
pub const MEMORY_CHANGED_NOTIFICATION: &str = "memory.changed";

/// Largest entry body before a warning, in bytes.
pub const MEMORY_BODY_SOFT_BYTES: usize = 2 * 1024;
/// Largest entry body, in bytes; longer writes are refused.
pub const MEMORY_BODY_HARD_BYTES: usize = 8 * 1024;
/// Index size before a warning, in bytes.
pub const MEMORY_INDEX_SOFT_BYTES: usize = 4 * 1024;
/// Index size limit for the shared scope; writes that would grow it further are refused.
pub const MEMORY_INDEX_HARD_BYTES: usize = 12 * 1024;
pub const MEMORY_TITLE_MAX_CHARS: usize = 100;
pub const MEMORY_DESCRIPTION_MAX_CHARS: usize = 200;
pub const MEMORY_SLUG_MAX_CHARS: usize = 64;

/// Which memory store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MemoryScope {
    /// "About you": account-level facts and preferences every Pal may read.
    User,
    /// One Pal's own memory.
    Pal { pal_id: PalId },
    /// What Koko learned in one project, shared by every agent that works there. An
    /// experiment, only offered while [`crate::ProjectMemorySettings::enabled`] is on or
    /// something is still saved.
    Project { project_id: crate::ProjectId },
}

/// What a project memory holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectMemoryKind {
    /// A lasting rule the user gave.
    Preference,
    /// Something that was settled.
    Decision,
    /// A command that failed and later passed, with the files edited in between.
    Fix,
    /// A finished piece of work.
    Goal,
}

/// The part of an entry only a project memory has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMemoryDetails {
    pub kind: ProjectMemoryKind,
    /// Koko's rules wrote it from a chat; otherwise an agent or the user did.
    pub automatic: bool,
    /// The chat it came from. That chat may be gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<crate::ThreadId>,
    /// How many older versions it replaced.
    #[serde(default)]
    pub replaces: u32,
}

/// What an entry is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryType {
    /// Who the user is and what they prefer.
    User,
    /// A reusable correction: what to do differently, why and when.
    Feedback,
    /// Background on ongoing work.
    Project,
    /// Where something lives or how to find it.
    Reference,
}

impl MemoryType {
    pub const ALL: [MemoryType; 4] = [MemoryType::User, MemoryType::Feedback, MemoryType::Project, MemoryType::Reference];

    pub fn as_str(self) -> &'static str {
        match self {
            MemoryType::User => "user",
            MemoryType::Feedback => "feedback",
            MemoryType::Project => "project",
            MemoryType::Reference => "reference",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryEntrySummary {
    /// The file name without `.md`, such as `feedback_short_answers`.
    pub name: String,
    #[serde(rename = "type")]
    pub kind: MemoryType,
    pub title: String,
    pub description: String,
    pub updated_at: DateTime<Utc>,
    /// Only on an entry of a project's memory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectMemoryDetails>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryEntry {
    #[serde(flatten)]
    pub summary: MemoryEntrySummary,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryScopeInfo {
    pub scope: MemoryScope,
    /// "About you", the Pal's name or the project's.
    pub label: String,
    pub entries: u32,
    pub index_bytes: u32,
    /// The Pal's memory switch, or the project memory experiment's; always true for the shared scope.
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryScopesResult {
    pub scopes: Vec<MemoryScopeInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryListParams {
    pub scope: MemoryScope,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryListResult {
    pub entries: Vec<MemoryEntrySummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryReadParams {
    pub scope: MemoryScope,
    pub name: String,
}

/// A user's edit from the Saved Memories surface. The description is refreshed
/// from the body's first sentence. `expected_updated_at` is the time the editor
/// opened the entry; a later change by a session is a conflict unless `force`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryUpdateParams {
    pub scope: MemoryScope,
    pub name: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryDeleteParams {
    pub scope: MemoryScope,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryClearParams {
    pub scope: MemoryScope,
    /// Must be true.
    pub confirm: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemorySearchParams {
    /// Absent searches "About you" and every Pal; a project is searched on its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<MemoryScope>,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MemorySearchHit {
    pub scope: MemoryScope,
    #[serde(flatten)]
    pub summary: MemoryEntrySummary,
    /// A short excerpt with matches wrapped in `**`.
    pub snippet: String,
    pub score: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MemorySearchResult {
    pub hits: Vec<MemorySearchHit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryChangedNotification {
    pub scope: MemoryScope,
    /// Absent when the whole scope changed (cleared).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// The name of the tool Pal sessions use for memory. Clients render a reply's
/// "Remembered" and "Read N memories" lines from its calls.
pub const PAL_MEMORY_TOOL: &str = "koko_memory";

/// The name of the tool every agent of a project uses for the project's memory.
pub const PROJECT_MEMORY_TOOL: &str = "koko_project_memory";

// ---- groups ----
//
// A Pal group chat: the user and up to six Pals in one timeline. A user message starts a
// round in which the responding Pals take turns (the upstream local bot group engine). Each
// Pal speaks through its own conversation for the group, so its persona and memory
// stay its own; only the group timeline below is shared.

pub type PalGroupId = uuid::Uuid;

/// Notification sent after a group, its members, its timeline or its running round changed.
/// Clients re-read `pals.groups.list` and, for an open group, the messages after the last
/// `seq` they hold.
pub const PAL_GROUPS_CHANGED_NOTIFICATION: &str = "pals.groups.changed";

/// Fewest and most Pals in a group.
pub const PAL_GROUP_MIN_MEMBERS: usize = 1;
pub const PAL_GROUP_MAX_MEMBERS: usize = 6;
/// Longest group name, in characters.
pub const PAL_GROUP_NAME_MAX_CHARS: usize = 40;
/// Longest user message, in characters.
pub const PAL_GROUP_MESSAGE_MAX_CHARS: usize = 8_000;
/// Longest group instructions, in characters.
pub const PAL_GROUP_PROMPT_MAX_CHARS: usize = 8_000;
/// Default and largest page of `pals.groups.messages`.
pub const PAL_GROUP_PAGE_SIZE: u32 = 100;
/// A Pal reply that is exactly this (or empty) means it chose to stay quiet. Clients
/// hide streamed text while it is still a prefix of this word.
pub const PAL_GROUP_NO_REPLY: &str = "NO_REPLY";

/// Who answers a user message that mentions no Pal.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupReplyMode {
    /// Every active Pal.
    #[default]
    All,
    /// Nobody: only mentioned Pals answer.
    Mentioned,
}

/// How the first circle of a broadcast round runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupSpeakingMode {
    /// A message to everyone gets the first answers at once, then Pals take turns.
    #[default]
    Auto,
    /// Pals always answer one after another.
    Sequential,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupMemberStatus {
    #[default]
    Active,
    /// Stays in the group but does not answer; mentioning it posts a notice.
    Inactive,
}

/// Per-Pal settings inside one group (the upstream per-bot group settings, for a single owner).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupBotSettings {
    /// The model this Pal uses in this group instead of its own. Applies to the Pal's
    /// next conversation for the group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<PalModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupMember {
    pub pal_id: PalId,
    #[serde(default)]
    pub status: PalGroupMemberStatus,
    #[serde(default)]
    pub settings: PalGroupBotSettings,
}

/// The round that is running, when one is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupRound {
    pub id: uuid::Uuid,
    /// The Pals taking part, in their first order.
    pub responders: Vec<PalId>,
    /// The Pals whose turn is running right now.
    pub speaking: Vec<PalId>,
    /// The conversation each of them answers in, in the order of `speaking`: where it
    /// waits for the user, and whose browser it uses.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub speaking_threads: Vec<ThreadId>,
    /// Pal messages posted so far in this round.
    pub posted: u32,
    pub started_at: DateTime<Utc>,
    /// 0 for a round the user started; n for the nth round "Keep talking" added.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub auto_round: u32,
}

fn is_zero_u32(value: &u32) -> bool {
    *value == 0
}

/// Tell an absent field (`None`) from an explicit `null` (`Some(None)`).
fn present_or_null<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroup {
    pub id: PalGroupId,
    pub name: String,
    #[serde(default)]
    pub reply_mode: PalGroupReplyMode,
    #[serde(default)]
    pub speaking_mode: PalGroupSpeakingMode,
    /// In member order, which is also the order Pals answer in.
    pub members: Vec<PalGroupMember>,
    /// Rules every Pal follows in this group, with the highest priority.
    #[serde(default)]
    pub group_prompt: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round: Option<PalGroupRound>,
    /// The newest message, for lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<PalGroupMessage>,
    /// The Pal who splits work into a plan. When set, a request to the whole group
    /// first asks it whether to split; without it, only "Split the work" plans, with
    /// the first active Pal organizing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organizer_pal_id: Option<PalId>,
    /// After a round, the same Pals go on by themselves for up to
    /// [`crate::PAL_GROUP_KEEP_TALKING_MAX_ROUNDS`] more rounds.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keep_talking: bool,
    /// A plan's next step starts by itself once the current one finished.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_continue_plan: bool,
    /// The plan that is proposed, running or waiting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<crate::PalGroupPlan>,
    /// The organizer deciding whether to split the newest request, while it does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planning: Option<PalId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PalGroupAuthor {
    User,
    Pal {
        pal_id: PalId,
    },
    /// Koko itself (a round-end marker).
    System,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupMessageKind {
    #[default]
    Message,
    /// A line about a Pal (`notice` says which), authored by that Pal.
    Notice,
    /// The round ended; `continue` starts another with the same Pals (listed in `mentions`).
    RoundEnd,
    /// The organizer proposed a plan (`plan_id`); authored by the organizer.
    Plan,
    /// Every step of a plan (`plan_id`) finished.
    PlanEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupNotice {
    /// The Pal was mentioned but is inactive, paused or gone.
    MemberUnavailable,
    /// The Pal's turn failed; it sits out the rest of the round. `text` says why.
    MemberFailed,
    /// The Pal's turn ran out of time.
    MemberTimeout,
    /// The organizer could not make a plan. `text` says why.
    PlanFailed,
    /// The user stopped a plan.
    PlanStopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupMessage {
    pub id: uuid::Uuid,
    pub group_id: PalGroupId,
    /// Position in the timeline, from 1, without gaps.
    pub seq: u64,
    pub author: PalGroupAuthor,
    #[serde(default)]
    pub text: String,
    /// Pals the message addresses; for a round end, the Pals of that round.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<PalId>,
    /// The user addressed everyone (`@everyone`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mention_all: bool,
    #[serde(default)]
    pub kind: PalGroupMessageKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<PalGroupNotice>,
    pub created_at: DateTime<Utc>,
    /// Files the user attached.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::PalGroupAttachment>,
    /// The plan a plan message, a step hand-off or a plan end belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<uuid::Uuid>,
    /// Files a plan step made or changed, relative to the plan's folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

/// Payload of [`PAL_GROUPS_CHANGED_NOTIFICATION`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsChangedNotification {
    pub group_id: PalGroupId,
    /// The newest message, when the timeline grew.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsListResult {
    /// Newest activity first.
    pub groups: Vec<PalGroup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupIdParams {
    pub group_id: PalGroupId,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsCreateParams {
    pub name: String,
    /// One to six Pals, in answering order.
    pub pal_ids: Vec<PalId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_mode: Option<PalGroupReplyMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaking_mode: Option<PalGroupSpeakingMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_prompt: Option<String>,
}

/// Changes to a group. Absent fields stay as they are; `members` replaces the whole
/// list (its order is the answering order). A change of members stops a running round.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsUpdateParams {
    pub group_id: PalGroupId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_mode: Option<PalGroupReplyMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaking_mode: Option<PalGroupSpeakingMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<PalGroupMember>>,
    /// The organizer: a member, or `null` for none.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_or_null")]
    pub organizer_pal_id: Option<Option<PalId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_talking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_continue_plan: Option<bool>,
}

/// A page of the timeline. Without cursors, the newest page. `before_seq` pages back,
/// `after_seq` reads what came after a message the client already holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsMessagesParams {
    pub group_id: PalGroupId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<u64>,
    /// At most [`PAL_GROUP_PAGE_SIZE`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsMessagesResult {
    /// Oldest first.
    pub messages: Vec<PalGroupMessage>,
    /// More messages exist beyond this page in the direction read.
    pub has_more: bool,
}

/// A user message. Mentions picked in the composer win over `@name` text in `text`.
/// `text` may be empty when files are attached.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsSendParams {
    pub group_id: PalGroupId,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<PalId>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mention_all: bool,
    /// Makes a retried send post once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<uuid::Uuid>,
    /// At most [`crate::PAL_GROUP_ATTACHMENTS_MAX`] uploaded files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::PalGroupAttachment>,
    /// Ask the organizer to split this request into a plan.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub split_work: bool,
}

/// Private, machine-local initiative. Never included in profiles or packages.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalHeartbeat {
    pub revision: u64,
    pub enabled: bool,
    pub interval_minutes: u16,
    pub quiet_start: u8,
    pub quiet_end: u8,
    pub next_at: Option<DateTime<Utc>>,
    pub intentions: Vec<PalIntention>,
    pub history: Vec<HeartbeatRun>,
    pub message: Option<HeartbeatMessage>,
    pub month_tokens: u64,
    pub preview: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalIntention {
    pub id: uuid::Uuid,
    pub text: String,
    pub due: DateTime<Utc>,
    pub expires: DateTime<Utc>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HeartbeatRun {
    pub at: DateTime<Utc>,
    pub outcome: String,
    pub tokens: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HeartbeatMessage {
    pub id: uuid::Uuid,
    pub thread_id: ThreadId,
    pub at: DateTime<Utc>,
    pub text: String,
    pub reason: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PalsHeartbeatParams {
    pub pal_id: PalId,
    pub revision: u64,
    #[serde(flatten)]
    pub action: HeartbeatAction,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum HeartbeatAction {
    Configure { enabled: bool, interval_minutes: u16, quiet_start: u8, quiet_end: u8 },
    Remember { text: String },
    Forget { id: uuid::Uuid },
    Dismiss { id: uuid::Uuid },
    Later { id: uuid::Uuid },
    Run,
}

// ---- thread Pal mentions and inline consultations ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadPalMention {
    pub pal_id: PalId,
    pub display_name: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalConsultationStatus {
    #[default]
    Running,
    Completed,
    Stopped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalConsultationToolActivity {
    pub id: String,
    pub name: String,
    pub summary: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub is_error: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPalStopParams {
    pub thread_id: ThreadId,
    /// Stop one active consultation, or omit to stop all active consultations on this thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consultation_id: Option<uuid::Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPalStopResult {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stopped_ids: Vec<uuid::Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPalRetryParams {
    pub thread_id: ThreadId,
    pub consultation_id: uuid::Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPalRetryResult {
    pub consultation_id: uuid::Uuid,
}

#[cfg(test)]
mod mention_tests {
    use super::*;

    #[test]
    fn parse_pal_mention_path_validates_prefix_and_uuid() {
        let id = uuid::Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0042);
        assert_eq!(parse_pal_mention_path(&format!("{PAL_MENTION_PREFIX}{id}")), Some(id));
        assert_eq!(parse_pal_mention_path(&format!("koko://pal/{id}")), Some(id));
        assert_eq!(parse_pal_mention_path(&format!("koko://pal/{id}/")), None);
        assert_eq!(parse_pal_mention_path("koko://pal/not-a-uuid"), None);
        assert_eq!(parse_pal_mention_path("koko://pal/"), None);
        assert_eq!(parse_pal_mention_path(&format!("https://pal/{id}")), None);
        assert_eq!(parse_pal_mention_path(&id.to_string()), None);
    }

    #[test]
    fn pal_consultation_types_round_trip_and_default() {
        let mention = ThreadPalMention { pal_id: uuid::Uuid::from_u128(1), display_name: "Riri".into() };
        let wire = serde_json::to_value(&mention).unwrap();
        assert_eq!(serde_json::from_value::<ThreadPalMention>(wire).unwrap(), mention);

        for (status, expected) in [
            (PalConsultationStatus::Running, "running"),
            (PalConsultationStatus::Completed, "completed"),
            (PalConsultationStatus::Stopped, "stopped"),
            (PalConsultationStatus::Failed, "failed"),
        ] {
            let wire = serde_json::to_value(status).unwrap();
            assert_eq!(wire, serde_json::json!(expected));
            assert_eq!(serde_json::from_value::<PalConsultationStatus>(wire).unwrap(), status);
        }
        assert_eq!(PalConsultationStatus::default(), PalConsultationStatus::Running);

        let tool: PalConsultationToolActivity =
            serde_json::from_value(serde_json::json!({ "id": "t1", "name": "read", "summary": "README.md" })).unwrap();
        assert!(!tool.completed);
        assert!(!tool.is_error);

        let stop_all: ThreadsPalStopParams = serde_json::from_value(serde_json::json!({ "thread_id": ThreadId::nil() })).unwrap();
        assert_eq!(stop_all.consultation_id, None);
        assert!(serde_json::to_value(&stop_all).unwrap().get("consultation_id").is_none());

        let stop_result = ThreadsPalStopResult { stopped_ids: Vec::new() };
        assert!(serde_json::to_value(&stop_result).unwrap().get("stopped_ids").is_none());

        let retry = ThreadsPalRetryParams { thread_id: ThreadId::nil(), consultation_id: uuid::Uuid::from_u128(7) };
        assert_eq!(serde_json::from_value::<ThreadsPalRetryParams>(serde_json::to_value(&retry).unwrap()).unwrap(), retry);

        let retry_result = ThreadsPalRetryResult { consultation_id: uuid::Uuid::from_u128(8) };
        assert_eq!(serde_json::from_value::<ThreadsPalRetryResult>(serde_json::to_value(&retry_result).unwrap()).unwrap(), retry_result);
    }

    #[test]
    fn pal_consultation_thread_ids_defaults_empty_and_omits_when_empty() {
        let mut pal = Pal {
            id: uuid::Uuid::from_u128(1),
            heartbeat: None,
            profile: PalProfile::default(),
            version: 1,
            status: PalStatus::Active,
            built_in: false,
            hidden: false,
            pinned: false,
            canonical_thread_id: None,
            thread_ids: Vec::new(),
            review_thread_id: None,
            consultation_thread_ids: Vec::new(),
            home_dir: "/tmp/pal".into(),
            attention: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            last_activity_at: None,
        };
        let wire = serde_json::to_value(&pal).unwrap();
        assert!(wire.get("consultation_thread_ids").is_none());
        let restored: Pal = serde_json::from_value(wire).unwrap();
        assert!(restored.consultation_thread_ids.is_empty());

        let lane = ThreadId::from_u128(99);
        pal.consultation_thread_ids.push(lane);
        let wire = serde_json::to_value(&pal).unwrap();
        assert_eq!(wire["consultation_thread_ids"], serde_json::json!([lane]));
        assert_eq!(serde_json::from_value::<Pal>(wire).unwrap().consultation_thread_ids, vec![lane]);
    }
}
