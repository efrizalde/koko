// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals (#248): creating a Pal from a description, and how a Pal keeps learning.
//!
//! - `pals.drafts.create` asks a model for a draft Pal (background, conversation style, a
//!   suggested name and emoji, up to eight suggested skills and the composed soul) from the
//!   user's description. A draft lives in the daemon for an hour; `pals.create` with its
//!   `draft_id` applies it. There is no generated greeting: the first message stays a fixed
//!   line and the Pal speaks for real on the first turn (the upstream `botCreationDraft.ts`).
//! - The nightly learning review runs a Pal's own turn, at night in this machine's time zone,
//!   once enough has happened since the last one; the weekly memory tidy goes over the Pals
//!   with the most backlog (the upstream `botProjectMemoryReview.ts` and `globalMemoryTidy.ts`).
//!   `pals.learning.*` reads and changes their switches and runs a review now. A change is
//!   announced with `pals.changed` for the Pal.
//!
//! "Learned skill" receipts need no wire type: clients derive them from the turn's file
//! tool calls that write under the Pal's `skills/` folder (`home_dir` on the Pal).

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::pals::{PalAvatar, PalId};

/// Longest description a draft is made from, in characters (upstream: 4000).
pub const PAL_DRAFT_DESCRIPTION_MAX_CHARS: usize = 4_000;
/// Most skills a draft suggests (upstream: 8).
pub const PAL_DRAFT_SKILLS_MAX: usize = 8;
/// How long a draft can be applied, in seconds (upstream: one hour).
pub const PAL_DRAFT_TTL_SECS: u64 = 60 * 60;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsDraftsCreateParams {
    /// What the user wants the Pal to be: a character sketch, a job, interests.
    pub description: String,
    /// A name the user already chose; the model suggests one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// One skill a draft suggests, written to `skills/<slug>/SKILL.md` when the draft is applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalDraftSkill {
    /// Folder name: lowercase ASCII kebab case.
    pub slug: String,
    pub name: String,
    /// When to use it.
    pub description: String,
    /// The method, as Markdown steps.
    pub steps: String,
}

/// A Pal drafted from a description. Nothing exists until `pals.create` applies it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalDraft {
    pub draft_id: String,
    pub expires_at: DateTime<Utc>,
    /// A suggested name, unique among the user's Pals (or the name the user gave).
    pub name: String,
    /// A first-person self-introduction for the profile.
    pub description: String,
    pub background: String,
    pub conversation_style: String,
    /// The soul the Pal gets: background, style and the current profile.
    pub soul: String,
    /// A suggested emoji avatar. Koko generates no avatar images.
    pub avatar: PalAvatar,
    pub skills: Vec<PalDraftSkill>,
}

/// Which background job ran.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalLearningJob {
    /// The nightly learning review of one Pal.
    Review,
    /// The weekly memory tidy across Pals.
    Tidy,
}

/// How a run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalLearningOutcome {
    /// Still running.
    Running,
    /// The Pal saved, merged or deleted memories or skills.
    Updated,
    /// The run found nothing worth changing.
    NoChanges,
    Failed,
}

/// One run of a background job for a Pal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalLearningRun {
    pub job: PalLearningJob,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
    pub outcome: PalLearningOutcome,
    /// The user started it.
    #[serde(default)]
    pub manual: bool,
    /// What the run reported, or why it failed, in a short line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// A Pal's learning switches and the last runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalLearningState {
    pub pal_id: PalId,
    /// The nightly review is on for this Pal. It runs only while memory is on.
    pub nightly_review: bool,
    /// The Pal's memory is on (the review and the tidy skip a Pal whose memory is off).
    pub memory_enabled: bool,
    /// The weekly memory tidy is on (one switch for every Pal).
    pub weekly_tidy: bool,
    /// A review or tidy of this Pal is running now.
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_review: Option<PalLearningRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tidy: Option<PalLearningRun>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalsLearningSetParams {
    pub pal_id: PalId,
    /// Turn this Pal's nightly review on or off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nightly_review: Option<bool>,
    /// Turn the weekly memory tidy on or off for every Pal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_tidy: Option<bool>,
}
