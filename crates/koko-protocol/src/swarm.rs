//! Wire types for Antigravity `/swarm` visibility across desktop and mobile.
//!
//! Snapshots are read-only projections of Antigravity's on-disk swarm directory
//! (`<agy_home>/.gemini/antigravity-cli/brain/<conv>/.system_generated/swarm/`)
//! enriched with matching Koko child `ThreadId` links when available.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{ProviderKind, ThreadId};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SwarmMemberStatus {
    Working,
    #[default]
    Waiting,
    Killed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SwarmFailureKind {
    Error,
    Quota,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmMemberFailure {
    pub kind: SwarmFailureKind,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmMember {
    pub name: String,
    pub role: String,
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub status: SwarmMemberStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_mode: Option<String>,
    #[serde(default)]
    pub steps: u64,
    #[serde(default)]
    pub posts: u64,
    #[serde(default)]
    pub unread: u64,
    #[serde(default)]
    pub last_read_seq: u64,
    #[serde(default)]
    pub last_post_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_post_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<SwarmMemberFailure>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmMessage {
    pub seq: u64,
    pub agent: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub channel: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub all: bool,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmChannel {
    pub name: String,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub created_by: String,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmGoal {
    pub title: String,
    #[serde(default)]
    pub line: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmPlanThread {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmPlan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<SwarmGoal>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tasks: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<SwarmPlanThread>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SwarmAttentionKind {
    Error,
    Quota,
    Stuck,
    Decision,
    Failure,
    Review,
    Fyi,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmAttentionItem {
    pub id: String,
    pub kind: SwarmAttentionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmOverviewWorkstream {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owners: Vec<String>,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmOverviewItem {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SwarmOverview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase_label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workstreams: Vec<SwarmOverviewWorkstream>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub milestones: Vec<SwarmOverviewItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risks: Vec<SwarmOverviewItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadSwarmSnapshot {
    pub id: String,
    pub title: String,
    pub provider: ProviderKind,
    #[serde(default)]
    pub head: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<SwarmPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<SwarmOverview>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<SwarmChannel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<SwarmMember>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub messages: Vec<SwarmMessage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attention: Vec<SwarmAttentionItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSwarmGetParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSwarmGetResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm: Option<ThreadSwarmSnapshot>,
    #[serde(default)]
    pub unchanged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
}
