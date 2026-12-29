//! Koko Pals (#248): Pal packages and moving a Pal to another computer.
//!
//! **Packages.** A Pal package is one `.kokopal` file: a JSON manifest that carries every
//! bundled file inline. It holds who the Pal is (name, description, avatar, hue, soul, an
//! optional system prompt), what it may do (capability switches, never a model, which is
//! pinned to a device), its own skills as files, knowledge documents, routines and a first-use
//! welcome. Every file is listed in `integrity` with its SHA-256; a package whose files and
//! hashes disagree is refused before anything is installed. Routines arrive switched off: the
//! user turns each one on. Installing never widens what a Pal may do, and an update keeps the
//! user's edits (soul, memory, what the Pal knows about them, history, routine choices).
//!
//! **Moving** (home transfer). `pals.move` packages a Pal fully (profile, memory entries,
//! skills, avatar, routines and what it knows about the user) and hands it to another member of
//! the network with `peer.pals.adopt` (feature [`crate::features::PALS_TRANSFER_V1`]). The new
//! home starts a fresh conversation seeded with a compact carry-over of the latest messages;
//! the old conversation stays on the old computer as an ordinary chat. The Pal is removed from
//! the old computer only after the new one confirmed. Whatever a budget left out is reported
//! as a gap, never dropped silently.
//!
//! The format follows the upstream native bot package (Apache-2.0), adapted to one file; see `THIRD_PARTY_NOTICES.md`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::ThreadId;
use crate::pals::{Pal, PalAvatar, PalId, PalVersionSummary};
use crate::schedule::ScheduleTiming;

/// The `format` every package names.
pub const PAL_PACKAGE_FORMAT: &str = "koko.pal";
/// The package format this Koko writes and reads.
pub const PAL_PACKAGE_FORMAT_VERSION: u32 = 1;
/// The file extension of a package, without the dot.
pub const PAL_PACKAGE_EXTENSION: &str = "kokopal";
/// Largest package file, in bytes of JSON text.
pub const PAL_PACKAGE_MAX_BYTES: usize = 12 * 1024 * 1024;
/// Largest bundled file once decoded, in bytes. The avatar image may be up to
/// [`crate::PAL_AVATAR_MAX_BYTES`].
pub const PAL_PACKAGE_FILE_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Largest sum of every bundled file once decoded, in bytes.
pub const PAL_PACKAGE_CONTENT_MAX_BYTES: usize = 8 * 1024 * 1024;
/// Most files in one package.
pub const PAL_PACKAGE_MAX_FILES: usize = 512;
/// Most routines in one package.
pub const PAL_PACKAGE_MAX_ROUTINES: usize = 16;
/// Longest first-use welcome, in characters.
pub const PAL_PACKAGE_WELCOME_MAX_CHARS: usize = 400;
/// How many of the latest messages a move carries to the new home.
pub const PAL_TRANSFER_CARRY_OVER_MESSAGES: usize = 80;
/// Largest carry-over of a move, in bytes.
pub const PAL_TRANSFER_CARRY_OVER_BYTES: usize = 24 * 1024;

/// The switches a package may set. There is no model: a model is chosen on each computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageCapabilities {
    #[serde(default = "yes")]
    pub memory: bool,
    #[serde(default = "yes")]
    pub tasks: bool,
    #[serde(default = "yes")]
    pub automations: bool,
    #[serde(default = "yes")]
    pub own_skills: bool,
    #[serde(default = "yes")]
    pub browser: bool,
}

fn yes() -> bool {
    true
}

impl Default for PalPackageCapabilities {
    fn default() -> Self {
        Self { memory: true, tasks: true, automations: true, own_skills: true, browser: true }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalPackageEncoding {
    /// `content` is the file's text.
    #[default]
    Utf8,
    /// `content` is the file's bytes in standard base64.
    Base64,
}

/// One bundled file. Paths use `/` and stay inside the package:
///
/// - `SOUL.md`, `system_prompt.md`
/// - `memories/USER.md` (only when the exporter chose to include it)
/// - `memories/<type>_<slug>.md` memory entries (only when the exporter chose to include them)
/// - `knowledge/<slug>.md` reference documents, installed as memory entries
/// - `skills/<slug>/...` the Pal's own skills; each skill folder has a `SKILL.md`
/// - `avatar.png`, `avatar.jpg` or `avatar.webp` (base64)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageFile {
    pub path: String,
    #[serde(default)]
    pub encoding: PalPackageEncoding,
    pub content: String,
}

/// A routine the Pal brings. A package's routines are always off (`enabled: false`); a move
/// keeps the user's choice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageRoutine {
    pub name: String,
    pub prompt: String,
    pub timing: ScheduleTiming,
    /// An IANA zone; empty uses the computer's own.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub time_zone: String,
    #[serde(default)]
    pub enabled: bool,
}

/// The `.kokopal` file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackage {
    /// Always [`PAL_PACKAGE_FORMAT`].
    pub format: String,
    pub format_version: u32,
    /// Lowercase letters, digits, dots and dashes; names the package across versions.
    pub package_id: String,
    /// Such as `1.2.0`.
    pub package_version: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// An emoji or preset avatar. An image avatar is the `avatar.*` file instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<PalAvatar>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    #[serde(default)]
    pub capabilities: PalPackageCapabilities,
    /// What the Pal says first, at most [`PAL_PACKAGE_WELCOME_MAX_CHARS`] characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub welcome: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub routines: Vec<PalPackageRoutine>,
    #[serde(default)]
    pub files: Vec<PalPackageFile>,
    /// Every file's path and the SHA-256 of its decoded bytes, in lowercase hex.
    #[serde(default)]
    pub integrity: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
}

/// What something left out was.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGapKind {
    Memory,
    Knowledge,
    Skill,
    Routine,
    Avatar,
    Conversation,
    UserContext,
    Profile,
}

/// Something an export, install, update or move could not carry, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalTransferGap {
    pub kind: PalGapKind,
    /// The file, entry or routine.
    pub item: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageSkillInfo {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub files: u32,
}

/// A Pal on this computer installed from the same package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageInstalled {
    pub pal_id: PalId,
    pub name: String,
    pub package_version: String,
}

/// What a package holds and asks for, read without installing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageSummary {
    pub package_id: String,
    pub package_version: String,
    pub format_version: u32,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<PalAvatar>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    /// The package brings an avatar image.
    #[serde(default)]
    pub has_image: bool,
    #[serde(default)]
    pub soul_chars: u32,
    #[serde(default)]
    pub has_system_prompt: bool,
    /// It brings what the Pal knew about the person who exported it.
    #[serde(default)]
    pub includes_user_context: bool,
    pub capabilities: PalPackageCapabilities,
    #[serde(default)]
    pub skills: Vec<PalPackageSkillInfo>,
    /// Knowledge document titles.
    #[serde(default)]
    pub knowledge: Vec<String>,
    /// Memory entries it brings.
    #[serde(default)]
    pub memories: u32,
    #[serde(default)]
    pub routines: Vec<PalPackageRoutine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub welcome: Option<String>,
    pub file_count: u32,
    /// Decoded bytes of every bundled file.
    pub content_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<PalPackageInstalled>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesExportParams {
    pub pal_id: PalId,
    /// Bring the Pal's memory entries.
    #[serde(default)]
    pub include_memory: bool,
    /// Bring what the Pal knows about you (`memories/USER.md`). Off unless asked.
    #[serde(default)]
    pub include_user_context: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesExportResult {
    /// A suggested file name, ending in `.kokopal`.
    pub file_name: String,
    /// The package file's text.
    pub package: String,
    pub summary: PalPackageSummary,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<PalTransferGap>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesInspectParams {
    /// The package file's text.
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesInstallParams {
    /// The package file's text.
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesInstallResult {
    pub pal: Pal,
    /// Routines added, all switched off.
    #[serde(default)]
    pub routines_added: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub welcome: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<PalTransferGap>,
}

/// Update a Pal installed from a package to another version of that package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesUpdateParams {
    pub pal_id: PalId,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsPackagesUpdateResult {
    pub pal: Pal,
    pub package_version: String,
    /// What the update changed (`soul`, `skills/notes/SKILL.md`, ...).
    #[serde(default)]
    pub updated: Vec<String>,
    /// What the user changed and the update left as it was.
    #[serde(default)]
    pub kept: Vec<String>,
    /// New routines added, switched off.
    #[serde(default)]
    pub routines_added: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<PalTransferGap>,
}

/// Move a Pal to another computer of the network.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsMoveParams {
    pub pal_id: PalId,
    /// The member to move it to.
    pub machine_id: String,
    /// The version the user saw; a Pal that changed since is not moved.
    pub expected_version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsMoveResult {
    pub machine_id: String,
    pub machine_name: String,
    /// The Pal on its new computer.
    pub pal_id: PalId,
    /// Its new conversation there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The messages carried over into the new conversation.
    #[serde(default)]
    pub carried_messages: u32,
    /// The old conversation, kept on this computer as an ordinary chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<PalTransferGap>,
}

/// Where a Pal installed from a package came from, and what the package last brought: the
/// SHA-256 of each field and file, so an update can tell the user's edits from its own.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalPackageOrigin {
    pub package_id: String,
    pub package_version: String,
    pub installed_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub baseline: BTreeMap<String, String>,
}

/// `peer.pals.adopt`: another member hands this one a Pal to keep (`pals.transfer.v1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerPalsAdoptParams {
    /// One move; a repeat with the same id answers with the Pal already made.
    pub transfer_id: uuid::Uuid,
    /// The Pal on the sending computer and the version that was packaged. A move of an older
    /// version than one this computer already took is refused.
    pub source_pal_id: PalId,
    /// User preferences and open ideas only. The new home needs its own consent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heartbeat: Option<crate::PalHeartbeat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heartbeat_guide: Option<String>,
    pub source_version: u32,
    /// The sending computer's version history, newest first, for the record.
    #[serde(default)]
    pub versions: Vec<PalVersionSummary>,
    pub package: PalPackage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_origin: Option<PalPackageOrigin>,
    /// The latest messages of its conversation, for the first turn on the new home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carry_over: Option<String>,
    #[serde(default)]
    pub carried_messages: u32,
    /// The sending computer's name.
    #[serde(default)]
    pub from_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerPalsAdoptResult {
    pub pal_id: PalId,
    /// Older peers ignore heartbeat fields. Keep the original until import is confirmed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub heartbeat_imported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<PalTransferGap>,
}
