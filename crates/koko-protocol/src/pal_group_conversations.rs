// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals (#248) group conversations: attachments on group messages and the
//! organizer's plan ("division of work"), ported from the upstream local bot group engine
//! (`botGroupChatService.ts`, `botGroupDivision.ts`, `botGroupPlanDecider.ts`).
//!
//! A plan splits one user request into at most six steps, each done by one Pal in
//! order. The organizer proposes it; the user starts it; each step's hand-off is posted
//! to the group. Status runs `proposed` → `running` ↔ `waiting` → `done`, or
//! `cancelled` when dismissed, stopped or replaced.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::AssetId;
use crate::pals::{PalGroupId, PalId};

/// Most attachments on one user message (the upstream `BOT_GROUP_ATTACHMENTS_MAX`).
pub const PAL_GROUP_ATTACHMENTS_MAX: usize = 20;
/// Most attachments one Pal turn carries (the upstream `MAX_TURN_ATTACHMENTS`).
pub const PAL_GROUP_TURN_ATTACHMENTS_MAX: usize = 40;
/// Most steps in a plan.
pub const PAL_GROUP_PLAN_MAX_STEPS: usize = 6;
/// Longest step task, in characters.
pub const PAL_GROUP_PLAN_TASK_MAX_CHARS: usize = 80;
/// Most rounds "Keep talking" adds after one user message or Continue.
pub const PAL_GROUP_KEEP_TALKING_MAX_ROUNDS: u32 = 3;

/// A file the user attached to a group message: an uploaded asset, as a thread
/// message's attachment part names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupAttachment {
    pub asset_id: AssetId,
    pub name: String,
    pub media_type: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupPlanStatus {
    /// Waiting for the user to start, change or dismiss it.
    #[default]
    Proposed,
    /// A step is running.
    Running,
    /// The current step finished or failed; the user continues or retries.
    Waiting,
    /// Every step finished.
    Done,
    /// Dismissed, stopped or replaced.
    Cancelled,
}

impl PalGroupPlanStatus {
    /// Whether the plan still takes part in the group (the upstream open plan).
    pub fn is_open(self) -> bool {
        matches!(self, Self::Proposed | Self::Running | Self::Waiting)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupPlanStepStatus {
    #[default]
    Pending,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupPlanStep {
    pub pal_id: PalId,
    /// What this Pal produces, at most [`PAL_GROUP_PLAN_TASK_MAX_CHARS`] characters.
    pub task: String,
    #[serde(default)]
    pub status: PalGroupPlanStepStatus,
    /// User messages waiting to reach this step's Pal.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pending_notes: u32,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupPlan {
    pub id: uuid::Uuid,
    pub group_id: PalGroupId,
    /// The Pal who proposed it.
    pub organizer_pal_id: PalId,
    /// The user message the plan answers.
    pub request_seq: u64,
    #[serde(default)]
    pub status: PalGroupPlanStatus,
    /// The step running or last run, from 0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_step: Option<u32>,
    pub steps: Vec<PalGroupPlanStep>,
    /// The folder every step works in, once the plan started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_dir: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalGroupPlanAction {
    /// Start a proposed plan at its first step.
    Start,
    /// Drop a proposed plan, or end a waiting one.
    Dismiss,
    /// Run the next step after the current one finished.
    Continue,
    /// Run the current step again after it failed.
    Retry,
    /// Stop the running step and end the plan.
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsPlanActParams {
    pub group_id: PalGroupId,
    pub plan_id: uuid::Uuid,
    pub action: PalGroupPlanAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PalGroupPlanStepEdit {
    /// Take the step out of a proposed plan (one step must stay).
    Remove,
    /// Give the step to another active Pal.
    Reassign { pal_id: PalId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalGroupsPlanEditParams {
    pub group_id: PalGroupId,
    pub plan_id: uuid::Uuid,
    /// The step, from 0.
    pub position: u32,
    pub edit: PalGroupPlanStepEdit,
}
