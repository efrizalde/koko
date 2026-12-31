//! Domain model shared by daemon and clients.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::event::NoticeLevel;
use crate::network::{InboundInfo, MoveInfo, NetworkSettings, Origin, RepoIdentity};

pub type ProjectId = Uuid;
/// Daemon-owned neutral workspace used by chats that are not attached to a
/// user project. Clients present these threads as project-free.
pub const FREE_CHAT_PROJECT_ID: ProjectId = Uuid::from_u128(1);

pub fn is_free_chat_project(id: ProjectId) -> bool {
    id == FREE_CHAT_PROJECT_ID
}
pub type ThreadId = Uuid;
pub type TurnId = Uuid;
pub type MessageId = Uuid;
pub type ApprovalId = Uuid;
pub type SubscriptionId = Uuid;
pub type AssetId = Uuid;
pub type TerminalId = Uuid;

/// Monotonic per-daemon event sequence number. Clients resume from the last one they saw.
pub type EventSeq = i64;

/// Coding agent backends the daemon can drive. Each has its own native driver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    ClaudeCode,
    Codex,
    Opencode,
    Pi,
    Omp,
    Cursor,
    Antigravity,
    GrokBuild,
    // Meta's Muse Code. Daemons before it was added can't read the kind either, and one kind they can't
    // read fails the whole message: see `ProviderKind::older_peers_read`.
    Muse,
    // Any agent that speaks the Agent Client Protocol: one from the ACP registry or a local command.
    // Each account of this kind is one agent (`ProviderAccount::acp`). Not in `ProviderKind::ALL`:
    // daemons before 0.28 can't read it, so nothing that loops over the native harnesses (and much of
    // that reaches other machines) ever names it. Daemons that take it list `acp.agents.v1`. A plain
    // comment, not a doc comment, so the schema keeps one string enum.
    Acp,
}

impl ProviderKind {
    /// The native harnesses, each with its own driver and binary. [`ProviderKind::Acp`] is left out on
    /// purpose (see there); [`ProviderKind::EVERY`] has it too.
    pub const ALL: [ProviderKind; 9] = [
        ProviderKind::ClaudeCode,
        ProviderKind::Codex,
        ProviderKind::Opencode,
        ProviderKind::Pi,
        ProviderKind::Omp,
        ProviderKind::Cursor,
        ProviderKind::Antigravity,
        ProviderKind::GrokBuild,
        ProviderKind::Muse,
    ];

    /// Whether every daemon that can join a network reads this kind. A list broadcast to other machines
    /// leaves the rest out, since an older daemon drops a whole message over one kind it can't read.
    pub fn older_peers_read(self) -> bool {
        !matches!(self, ProviderKind::Muse | ProviderKind::Acp)
    }

    /// Every kind this daemon can run: the native harnesses and ACP agents.
    pub const EVERY: [ProviderKind; 10] = [
        ProviderKind::ClaudeCode,
        ProviderKind::Codex,
        ProviderKind::Opencode,
        ProviderKind::Pi,
        ProviderKind::Omp,
        ProviderKind::Cursor,
        ProviderKind::Antigravity,
        ProviderKind::GrokBuild,
        ProviderKind::Muse,
        ProviderKind::Acp,
    ];

    /// Every harness name and `null`: the `enum` of an agent tool's optional `provider` parameter.
    /// Strict clients (Claude Code) reject any harness missing here, so it is never written by hand.
    pub fn json_enum_or_null() -> serde_json::Value {
        let mut names: Vec<serde_json::Value> = Self::ALL.iter().map(|kind| kind.as_str().into()).collect();
        names.push(serde_json::Value::Null);
        names.into()
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ProviderKind::ClaudeCode => "claude-code",
            ProviderKind::Codex => "codex",
            ProviderKind::Opencode => "opencode",
            ProviderKind::Pi => "pi",
            ProviderKind::Omp => "omp",
            ProviderKind::Cursor => "cursor",
            ProviderKind::Antigravity => "antigravity",
            ProviderKind::GrokBuild => "grok-build",
            ProviderKind::Muse => "muse",
            ProviderKind::Acp => "acp",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            ProviderKind::ClaudeCode => "Claude Code",
            ProviderKind::Codex => "Codex",
            ProviderKind::Opencode => "OpenCode",
            ProviderKind::Pi => "pi",
            ProviderKind::Omp => "Oh My Pi",
            ProviderKind::Cursor => "Cursor",
            ProviderKind::Antigravity => "Antigravity",
            ProviderKind::GrokBuild => "Grok Build",
            ProviderKind::Muse => "Muse Code",
            ProviderKind::Acp => "ACP agents",
        }
    }

    /// Executable name looked up on PATH when no override is configured.
    pub fn default_binary(self) -> &'static str {
        match self {
            ProviderKind::ClaudeCode => "claude",
            ProviderKind::Codex => "codex",
            ProviderKind::Opencode => "opencode",
            ProviderKind::Pi => "pi",
            ProviderKind::Omp => "omp",
            ProviderKind::Cursor => "agent",
            ProviderKind::Antigravity => "agy",
            ProviderKind::GrokBuild => "grok",
            ProviderKind::Muse => "muse",
            // Each ACP agent names its own program; there is none to look up.
            ProviderKind::Acp => "",
        }
    }
}

impl std::fmt::Display for ProviderKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::str::FromStr for ProviderKind {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        ProviderKind::EVERY.into_iter().find(|p| p.as_str() == s).ok_or_else(|| format!("unknown provider: {s}"))
    }
}

/// A configured account/instance of a provider. `default` is created implicitly.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
pub struct ProviderInstance {
    pub kind: ProviderKind,
    pub instance: String,
}

impl ProviderInstance {
    pub fn default_for(kind: ProviderKind) -> Self {
        Self { kind, instance: "default".into() }
    }
}

/// A named, native-isolated account. Secrets remain in the harness directory.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProviderAccount {
    pub name: String,
    pub directory: String,
    /// Palette key: blue | green | purple | pink | teal | amber. Unknown keys render without a dot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Last identity seen by the daemon, for instant rendering. Never a credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// The agent this account runs, for an account of [`ProviderKind::Acp`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp: Option<AcpAgent>,
}

/// One ACP agent: how to start it and where it came from. Arguments are passed as they are, one each,
/// with no shell in between.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgent {
    /// Where the program came from. A hand-registered or older record may not say; it reads as a
    /// local command instead of making the record unreadable (#422).
    #[serde(default)]
    pub source: AcpAgentSource,
    /// The ACP registry's id (`goose`, `gemini`), for an agent installed from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_id: Option<String>,
    /// The registry version installed (exact).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// The program to run: an absolute path, or a name looked up on `PATH` for a local command.
    pub program: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// The agent's environment. A secret's value is a `koko-secret:` reference, resolved only at start.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

/// Where an ACP agent's program comes from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcpAgentSource {
    /// Installed by Koko from the registry, at an exact version.
    Registry,
    /// A registry agent run from a program the user installed themselves, with the registry's arguments.
    Override,
    /// A command the user typed in.
    #[default]
    Local,
}

/// The target of the next message, separate from the admitted live session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SessionTarget {
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Availability of a provider binary on the daemon host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProviderModel {
    /// Model selector accepted by the provider (for example `gpt-5.6-sol` or `openai/gpt-5.6-sol`).
    pub id: String,
    pub display_name: String,
    /// Concrete model id the selector currently resolves to, when `id` is an
    /// alias (Claude's `opus` → `claude-opus-5-5`). Sessions report the concrete
    /// id, so clients match a thread's model against either field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_id: Option<String>,
    /// The harness's own one-line description (Claude Code: `Opus 5.5 · Best
    /// for everyday, complex tasks`), shown under the name in pickers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Upstream model provider. Harnesses that aggregate providers use this to build a paged picker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Effort values accepted for this model, in the provider's preferred order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    /// Whether the source reported this model's effort tiers at all.
    /// Empty `efforts` with this false means no tier information was
    /// provided (a custom connection or a bare model list), never that
    /// the model takes no effort; empty with this true means the source
    /// reported that there are no tiers to choose.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub efforts_reported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    /// Traits a model can be run with besides effort (Cursor's context size,
    /// fast mode). A picker shows one row for the model and one control per
    /// parameter instead of a row for every combination.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<ModelParameter>,
    /// The selectable combinations of `parameters`. Selecting one sends its
    /// `id` as the model; `id` on this row is the default combination.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variants: Vec<ModelVariant>,
    /// Whether the model accepts image input, when the harness reports it.
    /// `None` is unknown and never blocks a send; `Some(false)` stops image
    /// attachments before they are persisted or sent upstream, unless the
    /// user overrides it in `ProviderSettings::model_image_input`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_input: Option<bool>,
    /// Whether the model accepts audio input, when the harness reports it.
    /// `None` is unknown: audio then travels as a named file reference
    /// instead of native audio, and never blocks a send. `Some(false)`
    /// stops audio attachments before they are persisted or sent upstream,
    /// unless the user overrides it in
    /// `ProviderSettings::model_audio_input`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_input: Option<bool>,
}

/// One trait of a model. A parameter whose values are exactly `true` and
/// `false` is a switch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelParameter {
    pub id: String,
    pub label: String,
    pub values: Vec<ModelParameterValue>,
    /// Value of the model's default combination.
    pub default: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelParameterValue {
    pub value: String,
    pub label: String,
}

/// One combination of a model's parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelVariant {
    /// Model selector to send for this combination.
    pub id: String,
    /// Value of every parameter, keyed by `ModelParameter::id`.
    pub params: std::collections::BTreeMap<String, String>,
    /// Efforts this combination accepts; empty means the row's `efforts`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

/// A command advertised by a live harness's native protocol.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProviderCommand {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subcommands: Vec<ProviderCommand>,
}

/// Availability and selectable capabilities of a provider binary on the daemon host.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProviderStatus {
    pub kind: ProviderKind,
    pub display_name: String,
    pub available: bool,
    /// Resolved executable path when found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Human-readable reason when unavailable (not found, too old, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Which permission modes this provider can honor.
    pub supported_permission_modes: Vec<PermissionMode>,
    /// Whether the provider can fork its conversation, enabling conversation rewind.
    pub supports_fork: bool,
    pub supports_model_switch: bool,
    /// Whether effort can be changed after a provider session has started.
    #[serde(default)]
    pub supports_effort_switch: bool,
    /// Fallback effort choices when the catalog does not vary by model.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_efforts: Vec<String>,
    /// Models reported by the installed harness. Empty means the harness has no catalog API.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ProviderModel>,
    pub instances: Vec<String>,
}

/// The four permission modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionMode {
    /// Every tool call that mutates or executes asks for approval.
    Supervised,
    /// File edits proceed; shell and network still ask.
    AcceptEdits,
    /// The provider decides with its own safety heuristics; asks only when unsure.
    Auto,
    /// Nothing asks. Sandboxing is the provider's problem.
    FullAccess,
}

impl PermissionMode {
    pub const ALL: [PermissionMode; 4] =
        [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess];

    /// The mode in the words the pickers use.
    pub fn label(self) -> &'static str {
        match self {
            PermissionMode::Supervised => "Ask before acting",
            PermissionMode::AcceptEdits => "Allow edits",
            PermissionMode::Auto => "Automatic",
            PermissionMode::FullAccess => "Full access",
        }
    }
}

/// How a turn itself should work, orthogonal to [`PermissionMode`] (#111):
/// `default` is today's behavior, `plan` inspects and proposes without
/// mutating, and `debug` follows an evidence-first loop. The mode never
/// grants permission; it only steers the turn and, for `plan`, refuses
/// approval-gated mutations. Persisted per thread, overridable per turn, and
/// recorded on `turn_started` so transcripts explain themselves.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum InteractionMode {
    #[default]
    Default,
    Plan,
    Debug,
}

impl InteractionMode {
    pub const ALL: [InteractionMode; 3] = [InteractionMode::Default, InteractionMode::Plan, InteractionMode::Debug];

    pub fn as_str(self) -> &'static str {
        match self {
            InteractionMode::Default => "default",
            InteractionMode::Plan => "plan",
            InteractionMode::Debug => "debug",
        }
    }

    /// A stored value this build does not know reads as `default`, never an error.
    pub fn from_stored(value: Option<&str>) -> Self {
        match value {
            Some("plan") => InteractionMode::Plan,
            Some("debug") => InteractionMode::Debug,
            _ => InteractionMode::Default,
        }
    }

    pub fn is_default(&self) -> bool {
        *self == InteractionMode::Default
    }

    /// Whether this mode may mutate files or run mutating commands. Only
    /// `plan` forbids it; `debug` fixes like a default turn, just
    /// evidence-first, and neither mode grants extra permission.
    pub fn allows_mutation(self) -> bool {
        self != InteractionMode::Plan
    }

    /// Koko's own steering text for the mode, prepended to the provider's
    /// copy of the message (never the transcript's). `None` for `default`:
    /// today's behavior carries no extra instruction.
    pub fn instruction(self) -> Option<&'static str> {
        match self {
            InteractionMode::Default => None,
            InteractionMode::Plan => Some(
                "[Koko interaction mode: plan] This turn is for planning only. Inspect the relevant code and state,                  and ask questions when something is genuinely ambiguous, but do not edit, create, or delete files,                  and do not run commands that change files, git state, installed packages, or external systems.                  Read-only inspection is welcome. Approval-gated mutations are refused automatically in this mode,                  so do not attempt them. Present a concrete proposed plan: the goal, the steps in order, the files                  or areas each step touches, how each step is verified, and the risks or open questions. If your                  provider presents its own plan-approval prompt, do not implement until that prompt returns an                  approval; a chat message, and a question you compose yourself, are not an approval. If it returns                  an approval, implement the approved plan in this same turn. If there is no such prompt, end the                  turn with the proposed plan and do not start implementing it.",
            ),
            InteractionMode::Debug => Some(
                "[Koko interaction mode: debug] Debug evidence-first. First inspect the current state and reproduce                  the problem, or state plainly why it cannot be reproduced here. Form testable hypotheses and check                  them against evidence before changing anything. Fix the smallest root cause the evidence supports,                  then verify against the original symptom, not only against a new test. End with what you inspected,                  the evidence you found, what you changed (if anything), how the original symptom was verified, and                  any remaining uncertainty. If you are blocked, report the evidence so far and the exact next step                  instead of guessing. This mode grants no extra permission.",
            ),
        }
    }
}

/// Why the daemon itself changed a thread's interaction mode. Only the
/// daemon issues these (on `interaction_mode_changed`); no client request
/// carries one, so a client cannot forge the change or its reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum InteractionModeChangeReason {
    /// The person approved the provider's own plan-approval prompt inside
    /// the plan turn that asked it, so the turn implements the plan.
    PlanApproved,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    /// Absolute path on the daemon host.
    pub path: String,
    pub is_git: bool,
    /// Per-project override for "new threads use a worktree". Global default is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktrees_default: Option<bool>,
    /// Prefix for this project's task keys, such as `ADE`. Assigned from the
    /// project name when it is added; editable through `projects.update`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_prefix: Option<String>,
    /// When on, every new thread in the project also gets the project brief and an
    /// index of its notes at session start (not only the Coordinator's children).
    #[serde(default)]
    pub brief_in_all_threads: bool,
    /// This project's overrides of the Coordinator settings in
    /// [`OrchestrationSettings`]. Absent fields fall back to the global value;
    /// see [`OrchestrationSettings::effective_for`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator: Option<CoordinatorOverrides>,
    /// The space this project belongs to. Absent only for free chat and on daemons without spaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<SpaceId>,
    /// `group` for a parent folder of several git repositories. Absent means single.
    #[serde(default, skip_serializing_if = "ProjectKind::is_single")]
    pub kind: ProjectKind,
    /// Group members in order; the first is the primary (the group folder itself
    /// when it is a member, else the first member by path). Empty for single projects.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<ProjectMember>,
    /// Top-level entries of the group folder (files or folders, never a member or
    /// `.git`) the user chose to copy into each new worktree container, after
    /// `AGENTS.md`, `CLAUDE.md` and `.claude/`. Entries missing at copy time are skipped.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub worktree_copy: Vec<String>,
    /// Seed a new worktree with this checkout's installed dependencies when
    /// their lockfiles match exactly (`koko-git` seeding). On unless the user
    /// turned it off for this project; seeding never replaces project setup.
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub worktree_seed: bool,
    /// The user hid the "Add shared instructions" offer for this group.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub instructions_offer_dismissed: bool,
    /// What identifies this repository across machines, refreshed with Git status. Absent until
    /// the first refresh and for folders that are not repositories. For a group, the primary member's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoIdentity>,
    /// A group's members' identities, sorted. Empty for single projects.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoIdentity>,
    /// Additional folders anywhere on this machine, in display order (#997). The main folder
    /// (`path`) is never listed here and stays the project's identity, icon and default working
    /// directory. Empty for a project without additions. Only `projects.roots.apply` changes it;
    /// `projects.update` and an omitted field never do.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<ProjectRoot>,
    /// Bumped by every `projects.roots.apply`; an edit must name the revision it started from.
    /// Absent means 0 (never edited).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub roots_revision: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

pub type ProjectRootId = Uuid;

/// What an agent may do in an additional folder. New folders default to read-only.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RootAccess {
    #[default]
    ReadOnly,
    ReadWrite,
}

impl RootAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            RootAccess::ReadOnly => "read_only",
            RootAccess::ReadWrite => "read_write",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read_only" => Some(RootAccess::ReadOnly),
            "read_write" => Some(RootAccess::ReadWrite),
            _ => None,
        }
    }

    /// The narrower of two grants: a choice, a parent or a project edit can only take access away.
    pub fn narrowest(self, other: RootAccess) -> RootAccess {
        if self == RootAccess::ReadWrite && other == RootAccess::ReadWrite { RootAccess::ReadWrite } else { RootAccess::ReadOnly }
    }
}

/// A thread's record of one additional folder, fixed when the thread starts (#997).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadRoot {
    pub root_id: ProjectRootId,
    /// The alias when the thread started; history keeps it after a rename or removal.
    pub alias: String,
    /// The folder the project named when the thread started.
    pub source_path: String,
    /// Where this thread works in it: `source_path` in local mode, the thread's worktree of it in
    /// worktree mode.
    pub effective_path: String,
    /// The access this thread was given: never wider than the project's at start.
    pub access: RootAccess,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_git: bool,
    /// This thread's worktree of the folder's checkout (worktree mode, Git, read and write).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeInfo>,
    /// Branch the worktree forked from, or the branch checked out at start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

/// One additional folder of a project (#997): a Git checkout or a plain folder anywhere on the
/// daemon's machine, attached to the main project by logical membership, never by moving files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectRoot {
    /// Stable and opaque. A folder removed and added again gets a fresh id.
    pub id: ProjectRootId,
    /// Unique within the project, ignoring case; presentation only, never used to resolve a path.
    pub alias: String,
    /// The canonical absolute folder the user selected. A subfolder of a checkout keeps its own
    /// scope: it is never widened to the checkout's top level.
    pub path: String,
    /// The folder is inside a Git work tree.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_git: bool,
    /// The Git top level when it differs from `path` (the folder is a subfolder of a checkout).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_top_level: Option<String>,
    /// Default access for new threads.
    #[serde(default)]
    pub access: RootAccess,
    /// `ok` or `missing` from the last probe; additional folders are never `not_git`.
    pub status: MemberStatus,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectKind {
    #[default]
    Single,
    /// A parent folder whose members are git repositories inside it.
    Group,
}

impl ProjectKind {
    pub fn is_single(&self) -> bool {
        *self == ProjectKind::Single
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ProjectKind::Single => "single",
            ProjectKind::Group => "group",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemberStatus {
    Ok,
    /// The folder is gone (deleted or renamed).
    Missing,
    /// The folder exists but is no longer a git repository.
    NotGit,
}

/// One git repository of a group project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMember {
    /// '/'-separated, relative to `Project.path`; "." is the group folder itself.
    pub path: String,
    /// Display name: the last path component, or the group folder's name for ".".
    /// Two members with the same last component get their parent segment too ("a/api").
    pub name: String,
    pub status: MemberStatus,
}

/// A group thread's record of one member, fixed when the thread starts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadMember {
    /// Member path, relative to the project folder and to the thread cwd.
    pub path: String,
    pub name: String,
    /// False when the user left this member out of a worktree chat: it has no
    /// worktree and the agent is told to treat `source_path` as read-only.
    pub included: bool,
    /// Absolute path of the member's checkout when the thread started.
    pub source_path: String,
    /// Worktree mode: this member's worktree (path inside the container, branch `koko/<thread-id>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeInfo>,
    /// Branch the worktree forked from (worktree) or the branch checked out at start (local).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// Commit the worktree forked from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// Set once cleanup has run for this member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_state: Option<WorktreeState>,
    /// The member was missing or not a repository when the thread started, so
    /// it is not available to this thread.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
}

pub type SpaceId = Uuid;

/// A group of projects (work, personal…). Every project except free chat is in exactly one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Space {
    pub id: SpaceId,
    /// 1–32 characters, trimmed; unique ignoring case.
    pub name: String,
    /// The swatch behind initials and icons, and the fill while an image loads.
    pub color: SpaceColor,
    pub logo: SpaceLogo,
    /// 0-based order in the rail.
    pub position: u32,
    /// Exactly one space is the default. It can be renamed and restyled but not deleted.
    #[serde(default)]
    pub is_default: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SpaceColor {
    Blue,
    Green,
    Purple,
    Pink,
    Teal,
    Amber,
    Red,
    Graphite,
}

impl SpaceColor {
    /// Every swatch, in the order the first free one is picked for a new space.
    pub const ALL: [SpaceColor; 8] = [
        SpaceColor::Blue,
        SpaceColor::Green,
        SpaceColor::Purple,
        SpaceColor::Pink,
        SpaceColor::Teal,
        SpaceColor::Amber,
        SpaceColor::Red,
        SpaceColor::Graphite,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            SpaceColor::Blue => "blue",
            SpaceColor::Green => "green",
            SpaceColor::Purple => "purple",
            SpaceColor::Pink => "pink",
            SpaceColor::Teal => "teal",
            SpaceColor::Amber => "amber",
            SpaceColor::Red => "red",
            SpaceColor::Graphite => "graphite",
        }
    }

    /// Parses the stored string; an unknown colour (a newer daemon's database) reads as blue.
    pub fn from_stored(value: &str) -> SpaceColor {
        SpaceColor::ALL.into_iter().find(|c| c.as_str() == value).unwrap_or(SpaceColor::Blue)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SpaceLogo {
    /// The name's initials on the colour.
    Initials,
    /// A glyph from the client's curated set, on the colour. `icon` is a slug
    /// (`^[a-z0-9][a-z0-9-]{0,31}$`); clients that do not know it draw initials.
    Icon { icon: String },
    /// A square 128×128 PNG the daemon derived from an upload (`GET /assets/{id}`).
    Image { asset_id: AssetId },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ThreadStatus {
    Idle,
    Running,
    AwaitingApproval,
    Failed,
    Archived,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: String,
}

/// Where a thread started from a quoted selection (#290): the source thread,
/// the message the selection ended in (its event sequence there), and whose
/// message it was. Written once at creation and never changes, so the quote
/// in the first message stays traceable to its source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotedFrom {
    pub thread_id: ThreadId,
    pub seq: EventSeq,
    pub role: QuotedRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum QuotedRole {
    User,
    Assistant,
}

/// How a thread's diffs are laid out when the person chose in that thread:
/// one column (`unified`) or old and new side by side (`split`). Absent on a
/// thread means it follows the client's default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DiffLayout {
    Unified,
    Split,
}

impl DiffLayout {
    pub fn as_str(self) -> &'static str {
        match self {
            DiffLayout::Unified => "unified",
            DiffLayout::Split => "split",
        }
    }

    /// A stored value this build does not know reads as no choice, never an error.
    pub fn from_stored(value: Option<&str>) -> Option<Self> {
        match value {
            Some("unified") => Some(DiffLayout::Unified),
            Some("split") => Some(DiffLayout::Split),
            _ => None,
        }
    }
}

/// How the last finished turn asks for the reader (#990). `silent` turns
/// (a quiet scheduled check, an idle compaction) never enter the
/// needs-attention list, even after a disconnect or a cold start from a
/// cached list; `notify` turns follow the ordinary unread rules. Absent
/// means no policy: no turn has finished, a new turn is running, or the
/// last turn failed or was interrupted, and ordinary rules apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TurnAttentionPolicy {
    Silent,
    Notify,
}

impl TurnAttentionPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnAttentionPolicy::Silent => "silent",
            TurnAttentionPolicy::Notify => "notify",
        }
    }

    /// A stored value this build does not know reads as no policy, never an error.
    pub fn from_stored(value: Option<&str>) -> Option<Self> {
        match value {
            Some("silent") => Some(TurnAttentionPolicy::Silent),
            Some("notify") => Some(TurnAttentionPolicy::Notify),
            _ => None,
        }
    }
}

/// A durable problem that keeps a thread from being read normally. The
/// value names the failure class only, never stored content, so clients
/// can say why the thread cannot be read without quoting its data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadProblem {
    /// A stored event this build cannot decode. The rows stay untouched;
    /// the thread can be archived or deleted, and a later build may read
    /// it again.
    StoredEventUnreadable,
}

impl ThreadProblem {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadProblem::StoredEventUnreadable => "stored_event_unreadable",
        }
    }

    /// A stored value this build does not know reads as no problem, never
    /// an error that hides the thread.
    pub fn from_stored(value: Option<&str>) -> Option<Self> {
        match value {
            Some("stored_event_unreadable") => Some(ThreadProblem::StoredEventUnreadable),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Thread {
    pub id: ThreadId,
    pub project_id: ProjectId,
    pub title: String,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub permission_mode: PermissionMode,
    pub status: ThreadStatus,
    /// Set when startup recovery found this thread's stored events
    /// unreadable. Only recovery writes it and a thread upsert never
    /// touches it, so a stale copy cannot clear the problem state.
    /// Status stays Failed, or Archived for an archived thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<ThreadProblem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeInfo>,
    /// Working directory the agent runs in: the worktree path or the project path.
    pub cwd: String,
    /// The provider's own session id once bound, used for resume and fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    pub pinned: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Sequence of the last event on this thread. Clients use it to detect gaps.
    pub last_seq: EventSeq,
    /// Immutable parent for a Koko-managed helper thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_thread_id: Option<ThreadId>,
    /// Set when this thread is the project's Coordinator, the lead thread that
    /// plans and delegates. At most one non-archived thread per project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator_project_id: Option<ProjectId>,
    /// Set when this thread mirrors one provider-native subagent. Such a thread
    /// is read-only: it records what the subagent said and did, and its
    /// `parent_thread_id` is the thread (or subagent thread) that launched it.
    /// Clients that do not know about subagent threads must hide them from
    /// thread lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<SubagentInfo>,
    /// True exactly when `subagent` is set: the thread only records a provider
    /// subagent's work and refuses sends. Listings carry this marker so agents
    /// and clients never treat the thread as sendable; send to
    /// `parent_thread_id` instead.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
    /// Set when this thread is a child another thread delegated work to with
    /// `koko_agent_delegate`. Unlike `subagent` it is a normal, writable
    /// thread; `parent_thread_id` is the delegating thread. Clients that do
    /// not know about delegation hide such threads from thread lists the same
    /// way they hide subagents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<DelegationInfo>,
    /// Group threads: the members this thread started with, in project order. Never
    /// changes when the project's members change. Empty for single-repo threads.
    /// For a group worktree thread `worktree.path` and `cwd` are the container
    /// that holds one worktree per included member.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<ThreadMember>,
    /// The project's additional folders this thread may use (#997), fixed when it starts and never
    /// widened afterwards: a later project edit can only narrow what a resumed session gets. Empty
    /// for threads of projects without additions and for threads from before them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<ThreadRoot>,
    /// Set when another machine started this thread (a remote delegation, a forwarded call). Only a
    /// daemon sets it, from the live session, and it never changes. Absent for work the user started here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
    /// Set on the hidden, read-only thread a machine keeps for one thread of another machine: it records
    /// that thread's forwarded tool calls (`peer.tool.call`). Written once and never changes. Clients
    /// keep such threads out of lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbound: Option<Box<InboundInfo>>,
    /// Set while "Continue on…" is moving this thread to another machine (`departing`: it refuses sends
    /// until the target confirms) and after it moved (`departed`: read-only, with a link to the thread
    /// that continues the work). Only the daemon writes it, and a stale copy of the thread never changes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved: Option<MoveInfo>,
    /// Set when this thread was forked from another thread on this machine
    /// (`threads.fork`): the source thread and turn its history ends at, how
    /// the provider conversation carried over, and where the fork runs.
    /// Written once at fork time; the conversation field alone may change if
    /// a native fork falls back to reconstruction at the first send.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ForkLineage>,
    /// Set while the thread is settled: the person settled it, or no turn ran for the `older_after`
    /// auto-settle setting's time. A new turn, reopening and unarchiving take it out; pinned, busy, waiting,
    /// child and opted-out threads never auto-settle. Settled threads are listed like any other; clients group them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_at: Option<DateTime<Utc>>,
    /// The person chose "Never auto-settle" for this thread.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keep_out_of_older: bool,
    /// Set while the thread is snoozed until a deadline: it leaves the active and
    /// needs-attention lists and wakes at this time, or earlier on an approval, a
    /// question, a failure or a new message. Snooze is metadata on the thread,
    /// written only by `threads.update` and the wake paths; a thread upsert never
    /// touches it, so a stale copy cannot unsnooze it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<DateTime<Utc>>,
    /// Snoozed with no deadline: only a manual Wake (or an early-wake event) brings
    /// it back. Never set together with `snoozed_until`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub snoozed_indefinitely: bool,
    /// When the last timed snooze reached its deadline and woke the thread. Clients
    /// compare it with what they have seen to restore unread and post at most one
    /// reminder per snooze; a new snooze clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze_woke_at: Option<DateTime<Utc>>,
    /// The last finished turn's attention policy (#990), persisted on the
    /// thread so cached lists group the same as live ones. Only the turn
    /// lifecycle writes it (a turn starting clears it, a turn ending sets
    /// it, a failure clears it); a thread upsert never touches it, so a
    /// stale copy cannot resurrect a silent turn as needing attention.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_attention: Option<TurnAttentionPolicy>,
    /// A one-line account of the latest turn for the attention list (#178): how it ended, how many
    /// files it changed and how long it ran. Built from turn facts by the daemon a few seconds after
    /// the turn ends, never by a model; a new turn clears it and its own end replaces it. Stored with
    /// the row, but only the store's `thread_set_recap` writes it, so a stale upsert cannot bring an old one back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recap: Option<TurnRecap>,
    /// The plain text of the latest completed main-agent reply (Markdown stripped, about 240 characters, cut on a
    /// word with "…"), for thread lists. Never tool output, reasoning or subagent prose. The daemon fills it on
    /// `threads.list`, `threads.get` and the peer list snapshot only; it is not stored with the row, so a thread
    /// inside an event (`thread_created`, `thread_updated`) never carries it. Absent when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_reply_preview: Option<String>,
    /// The manually chosen next-turn target (#496), set only while it differs
    /// from what the thread runs now. The daemon fills it on `threads.list`,
    /// `threads.get` and the peer list snapshot only; it is not stored with
    /// the row, so a thread inside an event never carries it. Absent when no
    /// pick is pending and on older daemons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_turn_target: Option<SessionTarget>,
    /// Set when this thread was started from a quoted selection in another
    /// thread (#290): the source thread and message, so clients can render
    /// the linkage and jump back. Written once at creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted_from: Option<QuotedFrom>,
    /// The diff layout the person chose in this thread. Absent means the thread
    /// follows the client's default layout; only `threads.update` writes it, and
    /// a thread upsert never touches it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_layout: Option<DiffLayout>,
    /// The interaction mode chosen for this thread (#111): `plan` or `debug`
    /// steer every turn until changed; absent on the wire means `default`.
    /// Only `threads.update` writes it; a thread upsert never touches it, and
    /// a single turn may override it through `threads.send`.
    #[serde(default, skip_serializing_if = "InteractionMode::is_default")]
    pub interaction_mode: InteractionMode,
    /// The branch the checkout was on when this thread last ran, for a local
    /// (non-worktree, single-repository) thread: clients compare it with the
    /// checkout's current branch and warn before a send resumes the thread
    /// on a different one. Absent for worktree and group threads, a detached
    /// or non-git checkout, and threads that have not run since this was
    /// recorded. Only thread creation and a send write it; a thread upsert
    /// never clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Set while this thread is archived because the thread named here was
    /// archived and this finished child went with it (#457). Restoring that
    /// thread brings back exactly the children carrying its id; archiving or
    /// restoring this thread on its own clears it. Only the archive cascade
    /// writes it; a thread upsert never touches it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_with: Option<ThreadId>,
    /// The person's own labels for organizing the sidebar (urgent, waiting,
    /// experiment). Only `threads.update` writes them; they never reach the
    /// agent. Bounded by [`normalize_thread_tags`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Set when this thread is one run of a model comparison (#42): every
    /// sibling started from the same prompt carries the same group id, so
    /// clients can cross-link them. Written once at creation; settling or
    /// archiving one sibling never touches the others.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparison_group_id: Option<String>,
}

/// The most tags one thread carries: enough to organize, few enough that a
/// sidebar row stays a row.
pub const MAX_THREAD_TAGS: usize = 8;
/// The longest tag, in characters: a chip, not a sentence.
pub const MAX_THREAD_TAG_CHARS: usize = 24;

/// A tag list as stored: trimmed, inner whitespace collapsed, empties and
/// case-insensitive duplicates dropped (the first spelling wins), each tag
/// cut to [`MAX_THREAD_TAG_CHARS`] characters and the list to
/// [`MAX_THREAD_TAGS`]. Normalizing instead of refusing keeps every client
/// (and an older daemon's move or fork payload) from failing an edit over
/// one tag too many.
pub fn normalize_thread_tags(tags: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for tag in tags {
        let cleaned: String = tag.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_THREAD_TAG_CHARS).collect();
        let cleaned = cleaned.trim_end().to_string();
        if cleaned.is_empty() || out.iter().any(|kept| kept.eq_ignore_ascii_case(&cleaned)) {
            continue;
        }
        out.push(cleaned);
        if out.len() == MAX_THREAD_TAGS {
            break;
        }
    }
    out
}

/// What the delegating agent asked this child to be.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DelegationRole {
    Implementation,
    Research,
    Review,
    Design,
    Test,
    #[default]
    General,
}

impl DelegationRole {
    pub fn as_str(self) -> &'static str {
        match self {
            DelegationRole::Implementation => "implementation",
            DelegationRole::Research => "research",
            DelegationRole::Review => "review",
            DelegationRole::Design => "design",
            DelegationRole::Test => "test",
            DelegationRole::General => "general",
        }
    }
}

impl std::fmt::Display for DelegationRole {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Where a delegated child works.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DelegationWorkspace {
    /// The parent's checkout and branch.
    #[default]
    Shared,
    /// Its own git worktree on `koko/<child-id>`, seeded from the parent's
    /// current uncommitted state.
    Worktree,
}

impl DelegationWorkspace {
    pub fn as_str(self) -> &'static str {
        match self {
            DelegationWorkspace::Shared => "shared",
            DelegationWorkspace::Worktree => "worktree",
        }
    }
}

impl std::fmt::Display for DelegationWorkspace {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DelegationStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
    /// Cut off by a daemon restart.
    Interrupted,
}

impl DelegationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            DelegationStatus::Running => "running",
            DelegationStatus::Completed => "completed",
            DelegationStatus::Failed => "failed",
            DelegationStatus::Cancelled => "cancelled",
            DelegationStatus::Interrupted => "interrupted",
        }
    }
}

impl std::fmt::Display for DelegationStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Why a delegated child ended, when Koko can name it. Kept on the delegation
/// while a quota recovery wait holds its receipt, so the classification
/// survives the wait, a restart, and the trip back from another machine
/// instead of collapsing into a generic failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DelegationTerminalReason {
    /// The child's model could not be used (unknown, unsupported, or no access).
    ModelUnavailable,
    /// The child's account ran out of quota or hit its usage limit.
    QuotaExhausted,
}

impl DelegationTerminalReason {
    pub fn as_str(self) -> &'static str {
        match self {
            DelegationTerminalReason::ModelUnavailable => "model_unavailable",
            DelegationTerminalReason::QuotaExhausted => "quota_exhausted",
        }
    }

    /// The words a receipt shows for this reason.
    pub fn label(self) -> &'static str {
        match self {
            DelegationTerminalReason::ModelUnavailable => "model unavailable",
            DelegationTerminalReason::QuotaExhausted => "quota exhausted",
        }
    }
}

impl std::fmt::Display for DelegationTerminalReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// State of a delegated child's own worktree (`DelegationWorkspace::Worktree`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeState {
    Active,
    /// Left on disk because it was dirty or its branch is unmerged.
    Kept,
    Removed,
}

/// Files and lines changed between two commits.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DiffStat {
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
}

/// A shared-checkout edit that landed on a path a sibling delegation owns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DelegationConflict {
    /// Repo-relative path that was edited.
    pub path: String,
    /// The sibling thread whose `owns` globs cover `path`.
    pub owner_thread_id: ThreadId,
    pub at: DateTime<Utc>,
}

/// A Coordinator delegation that used another harness or model than the
/// default configured for its role. `provider` and `model` are the default that
/// was set aside (the child's own are on its thread), so a client can write
/// "Claude Opus 5.5 · instead of the Sonnet default: <reason>".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DefaultOverride {
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The Coordinator's reason, as it passed it in `override_reason`.
    pub reason: String,
}

/// Delegation metadata carried by a child [`Thread`] created with
/// `koko_agent_delegate`. Refreshed through `thread_updated`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DelegationInfo {
    /// Stable id agents use to refer to this delegation.
    pub task_id: Uuid,
    /// Idempotency key of the delegate call.
    pub operation_id: Uuid,
    /// Duplicate of `Thread::parent_thread_id` for convenience.
    pub parent_thread_id: ThreadId,
    /// 1 for a direct child of a top-level thread.
    pub depth: u8,
    #[serde(default)]
    pub role: DelegationRole,
    #[serde(default)]
    pub workspace: DelegationWorkspace,
    /// Set when a Coordinator chose another harness or model than the default
    /// configured for this child's role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_override: Option<DefaultOverride>,
    /// Globs relative to the checkout root this child owns (shared only).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owns: Vec<String>,
    pub status: DelegationStatus,
    /// The child's final assistant text of the completing turn (at most
    /// 16 KiB, truncated with a marker).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The named reason the child ended (or, while `status` is still running,
    /// the reason its receipt is held by a quota recovery wait).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<DelegationTerminalReason>,
    /// Repo-relative paths the child edited, deduplicated, at most 200.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_touched: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<DelegationConflict>,
    /// Worktree: the snapshot commit the worktree was seeded from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// Worktree: `koko/<child-id>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Worktree: HEAD when the child completed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    /// Worktree: `base_commit..head_commit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diffstat: Option<DiffStat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_state: Option<WorktreeState>,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
    /// Whether the delegating parent has been handed this outcome (delivered,
    /// steered or queued). Cleared when the delegation reaches a terminal state
    /// and set once its `AgentResultItem` is out, so a restart can re-send an
    /// outcome that was still waiting in the debounce window. Rows written
    /// before this field existed read as `true`: nothing is re-sent.
    #[serde(default = "default_true")]
    pub parent_notified: bool,
}

/// Why a message exists. `Task` is a delegation brief; `Warning` comes from
/// Koko itself (for example a file ownership clash).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadMessagePurpose {
    Task,
    Message,
    Question,
    Reply,
    Warning,
}

impl Thread {
    /// A delegated child another machine started here. Nothing on this machine is its parent, so `threads.list` lists it as a
    /// thread of its own (`origin` names the thread on the other machine that delegated it) and clients nest it under that thread.
    pub fn is_remote_child(&self) -> bool {
        self.delegation.is_some()
            && self.subagent.is_none()
            && self.parent_thread_id.is_none()
            && self.origin.as_ref().is_some_and(|origin| origin.thread_id.is_some())
    }
}

impl ThreadMessagePurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadMessagePurpose::Task => "task",
            ThreadMessagePurpose::Message => "message",
            ThreadMessagePurpose::Question => "question",
            ThreadMessagePurpose::Reply => "reply",
            ThreadMessagePurpose::Warning => "warning",
        }
    }
}

impl std::fmt::Display for ThreadMessagePurpose {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// How the sender asked for a thread message to be delivered.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadMessageDelivery {
    #[default]
    Queue,
    /// Into the recipient's running turn when its harness can steer; falls
    /// back to `Queue` otherwise.
    Steer,
}

impl ThreadMessageDelivery {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadMessageDelivery::Queue => "queue",
            ThreadMessageDelivery::Steer => "steer",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadMessageState {
    /// Blocked by the permission rule; waiting for the user to deliver or dismiss it.
    Held,
    Queued,
    Steered,
    /// The recipient's turn that consumed it has started.
    Delivered,
    /// A question that received its reply.
    Answered,
    Dismissed,
    Failed,
}

impl ThreadMessageState {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadMessageState::Held => "held",
            ThreadMessageState::Queued => "queued",
            ThreadMessageState::Steered => "steered",
            ThreadMessageState::Delivered => "delivered",
            ThreadMessageState::Answered => "answered",
            ThreadMessageState::Dismissed => "dismissed",
            ThreadMessageState::Failed => "failed",
        }
    }
}

/// A message one thread sent another through `koko_thread_send` (or Koko
/// sent on its own behalf). The row id is also the queued or steered message id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadMessageRecord {
    pub id: MessageId,
    /// Idempotency key of the send.
    pub operation_id: Uuid,
    /// `None` when Koko itself sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_thread_id: Option<ThreadId>,
    pub to_thread_id: ThreadId,
    pub purpose: ThreadMessagePurpose,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<MessageId>,
    pub body: String,
    /// Requested delivery.
    pub delivery: ThreadMessageDelivery,
    pub state: ThreadMessageState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_reason: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// How a held message left the held state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HeldResolution {
    Delivered,
    Dismissed,
}

/// One delegated agent's outcome inside an [`ContentPart::AgentResults`] batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AgentResultItem {
    pub task_id: Uuid,
    pub thread_id: ThreadId,
    pub title: String,
    pub provider: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub role: DelegationRole,
    pub status: DelegationStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The named reason the child ended, when Koko can name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<DelegationTerminalReason>,
    #[serde(default)]
    pub workspace: DelegationWorkspace,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    /// Worktree: the commit the worktree was seeded from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diffstat: Option<DiffStat>,
    /// At most 50.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_touched: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<DelegationConflict>,
}

/// Provider-native subagent metadata carried by a read-only child [`Thread`].
///
/// The title, model and effort live on the thread itself. This struct holds
/// the rest of what a subagent page needs and is refreshed (through
/// `thread_updated`) whenever the parent's runtime task for it changes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SubagentInfo {
    /// Provider-stable id of the runtime task in the parent thread. Together
    /// with the root thread it identifies this child thread.
    pub task_id: String,
    /// The thread that owns the provider session. For a subagent launched by
    /// another subagent this is the root, not `Thread::parent_thread_id`.
    /// `tasks.stop` and `tasks.background` accept the child thread id and
    /// resolve the session through it.
    pub root_thread_id: ThreadId,
    /// Turn of the root thread that launched the subagent.
    pub parent_turn_id: TurnId,
    /// Tool call in the parent that launched it, when the provider has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_thread_id: Option<String>,
    /// Provider agent type or role (`Explore`, `worker`, `task:general`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    pub status: RuntimeTaskStatus,
    #[serde(default)]
    pub backgrounded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tool_name: Option<String>,
    /// Latest progress or final result summary from the provider, as reported
    /// (see `progress` and `result` for the normalized one-line forms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// One live line while the subagent works: the provider's latest activity
    /// text, else the last tool it used (`Using Read`). Cleared once it settles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    /// First line of the subagent's final answer once it settled (its last
    /// message, else the provider's result summary, else the failure message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(default)]
    pub stats: RuntimeTaskStats,
    /// Whether `tasks.stop` / `tasks.background` currently work for it.
    #[serde(default)]
    pub capabilities: RuntimeTaskCapabilities,
    /// False when the harness only reports lifecycle (Pi/OMP and providers
    /// without native subagent forwarding): the transcript holds just the
    /// prompt and the outcome.
    #[serde(default)]
    pub transcript: bool,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
}

/// Image or document bytes kept outside the event log, in the data folder's
/// `assets/<hash>`, named by the SHA-256 of the bytes so a repeat is stored
/// once. Clients fetch them from the machine that owns the thread with
/// `GET /assets/{hash}`; the event never carries a URL.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
pub struct MediaRef {
    /// Lowercase hex SHA-256 of the bytes.
    pub hash: String,
    pub mime: String,
    /// Byte length of the file.
    pub size: u64,
    /// How the value it replaced was written, so it can be restored exactly.
    #[serde(default, skip_serializing_if = "MediaEncoding::is_base64")]
    pub encoding: MediaEncoding,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaEncoding {
    /// Plain base64 of the bytes.
    #[default]
    Base64,
    /// `data:<mime>;base64,<base64>`.
    DataUrl,
}

impl MediaEncoding {
    pub fn is_base64(&self) -> bool {
        *self == Self::Base64
    }
}

/// The key of the one-entry object that replaces a base64 string inside a
/// stored tool result: `{"koko_media": MediaRef}`.
pub const MEDIA_REF_KEY: &str = "koko_media";

/// Media at or below this many base64 characters stays inline in the event.
pub const MEDIA_INLINE_MAX_BASE64: usize = 16 * 1024;

/// One piece of a user message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
    },
    /// Inline image. `data` is base64 of the raw bytes.
    Image {
        media_type: String,
        data: String,
    },
    /// An image stored outside the event log (see [`MediaRef`]). The daemon
    /// writes this in place of a large `Image` and inlines it again for the
    /// provider; clients show it from the asset route.
    Media {
        media: MediaRef,
    },
    /// Inline audio. `data` is base64 of the raw bytes in their original
    /// format. The daemon writes this only into the provider's copy of a
    /// message whose audio attachment goes natively to a model that
    /// accepts audio; the stored message keeps the `Attachment`, so the
    /// transcript names the file and no base64 lands in the event log.
    Audio {
        media_type: String,
        data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    /// Uploaded attachment served by the daemon's HTTP asset route.
    Attachment {
        asset_id: AssetId,
        name: String,
        media_type: String,
        size: u64,
        /// Playing time of an audio attachment, when the daemon could read
        /// it from the file's own header. Absent when unknown.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    /// `@path` mention resolved relative to the thread cwd.
    FileMention {
        path: String,
    },
    /// Inert reference to an existing Koko thread. Selecting or rendering it
    /// never reads, wakes, or sends to the referenced thread. `agent` and
    /// `folder` snapshot the thread's agent and working folder at pick time,
    /// so the injected context names them even for a thread on another
    /// machine; the daemon prefers the live values when it holds the thread.
    ThreadReference {
        thread_id: ThreadId,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        folder: Option<String>,
    },
    /// A pull request the user referenced with `#<number>`. The daemon
    /// resolves it on the thread's machine when the message is sent and
    /// degrades it to a named problem in the provider's copy when the pull
    /// request cannot be reached from there.
    PullRequestReference {
        owner: String,
        repo: String,
        number: u64,
        url: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
        /// Group projects: the member repository (a `PullRequest.repo` path).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo_path: Option<String>,
    },
    /// A user-selected agent skill. Drivers translate this into the provider's
    /// native invocation syntax instead of treating a lookalike `$NAME` as a
    /// skill accidentally.
    Skill {
        name: String,
        /// Canonical `SKILL.md` path returned by the provider catalog. Codex
        /// requires it for its structured `skill` turn input; other drivers
        /// may use only the name.
        path: String,
    },
    /// A provider plugin or app the user pulled in with `@name`, such as
    /// Codex's Computer Use. `path` is the provider's own id for it
    /// (`plugin://name@marketplace` or `app://connector-id`); drivers without
    /// a structured form send the mention as text.
    Mention {
        name: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_name: Option<String>,
    },
    /// A message from another thread (or from Koko itself when
    /// `from_thread_id` is `None`). Providers receive it as flattened text; see
    /// [`thread_message_text`].
    ThreadMessage {
        /// The `thread_messages` row id; also the queued or steered message id.
        message_id: MessageId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_thread_id: Option<ThreadId>,
        from_title: String,
        purpose: ThreadMessagePurpose,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_to: Option<MessageId>,
        body: String,
    },
    /// A batch of delegated-agent outcomes delivered to the delegating thread.
    /// Providers receive it as flattened text; see [`agent_results_text`].
    AgentResults {
        items: Vec<AgentResultItem>,
    },
    /// A row Koko itself adds to a conversation, such as "Setup started".
    /// Clients draw it as a small system row, never a user bubble; it may sit in
    /// front of the user's own parts. Providers never receive it as written:
    /// the daemon swaps in its own instructions for the provider's copy, and a
    /// driver that meets one flattens `text`.
    SystemRow {
        kind: SystemRowKind,
        text: String,
        /// The schedule that started this run, when `kind` is
        /// [`SystemRowKind::Schedule`] and the run recorded it. Absent on
        /// rows written before it was stored; clients then show the caption
        /// without a link to the schedule.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        schedule_id: Option<Uuid>,
        /// Provider-only context for this row (a late schedule run's timing note): the daemon puts
        /// it in the provider's copy in place of the row, and clients never draw it. Absent when
        /// the provider gets nothing for the row, as on an on-time run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<String>,
    },
}

/// What a [`ContentPart::SystemRow`] announces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SystemRowKind {
    /// The Coordinator's setup interview began (a new Coordinator without a
    /// brief, or "Redo setup").
    CoordinatorSetup,
    /// The user chose "Tidy notes": the Coordinator was asked to check outdated
    /// memory notes. The provider's copy carries the instructions.
    CoordinatorTidyNotes,
    /// A schedule started this run ("From schedule Nightly triage"). Only the
    /// row is Koko's; the prompt that follows is the provider's copy.
    Schedule,
}

impl ContentPart {
    /// Provider-facing text of a [`ContentPart::ThreadMessage`] or
    /// [`ContentPart::AgentResults`]; `None` for every other part. Drivers
    /// flatten these parts through this one helper so every harness sees the
    /// same wording.
    pub fn orchestration_text(&self) -> Option<String> {
        match self {
            ContentPart::ThreadMessage { message_id, from_thread_id, from_title, purpose, reply_to, body } => {
                Some(thread_message_text(*message_id, *from_thread_id, from_title, *purpose, *reply_to, body))
            }
            ContentPart::AgentResults { items } => Some(agent_results_text(items)),
            ContentPart::SystemRow { text, .. } => Some(text.clone()),
            _ => None,
        }
    }
}

impl ContentPart {
    /// `orchestration_text` for a Coordinator's own copy, where a child result
    /// or a thread message is cut to [`LEAD_COPY_BYTES`] with a pointer to the
    /// rest. `None` for every part that is not a [`ContentPart::ThreadMessage`]
    /// or [`ContentPart::AgentResults`]. Stored messages and clients keep the
    /// full text; only the provider's copy is capped.
    pub fn lead_orchestration_text(&self) -> Option<String> {
        match self {
            ContentPart::ThreadMessage { message_id, from_thread_id, from_title, purpose, reply_to, body } => {
                let total = body.len();
                let (shown, cut) = cut_on_sentence(body, LEAD_COPY_BYTES);
                let mut text = thread_message_text(*message_id, *from_thread_id, from_title, *purpose, *reply_to, shown);
                if cut {
                    match from_thread_id {
                        Some(from) => text.push_str(&format!(
                            "\n\n[Message cut at {} of {total} bytes. Read the rest with koko_thread_read {from}.]",
                            shown.len()
                        )),
                        None => text.push_str(&format!("\n\n[Message cut at {} of {total} bytes.]", shown.len())),
                    }
                }
                Some(text)
            }
            ContentPart::AgentResults { items } => Some(agent_results_text_with(items, Some(LEAD_COPY_BYTES))),
            _ => None,
        }
    }
}

/// Bytes of a child result or thread message a Coordinator's own copy carries.
pub const LEAD_COPY_BYTES: usize = 1500;

/// `text` cut to at most `max` bytes, on a sentence boundary when the first
/// half has one (else on a word, else on a character), and whether it was cut.
pub fn cut_on_sentence(text: &str, max: usize) -> (&str, bool) {
    if text.len() <= max {
        return (text, false);
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let head = &text[..end];
    let sentence = head
        .char_indices()
        .filter(|(i, c)| match c {
            '\n' => true,
            '.' | '!' | '?' => head[i + 1..].chars().next().is_none_or(char::is_whitespace),
            _ => false,
        })
        .map(|(i, c)| i + c.len_utf8())
        .next_back()
        .filter(|cut| *cut >= max / 2);
    let cut = sentence.or_else(|| head.rfind(char::is_whitespace).filter(|cut| *cut >= max / 2)).unwrap_or(end);
    (text[..cut].trim_end(), true)
}

/// Provider-facing text for a [`ContentPart::ThreadReference`]: names the
/// thread's agent and folder when they are known, so the agent knows whose
/// work it is looking at and where it lives.
pub fn thread_reference_text(thread_id: ThreadId, title: &str, agent: Option<&str>, folder: Option<&str>) -> String {
    let mut facts = Vec::new();
    if let Some(agent) = agent.map(str::trim).filter(|agent| !agent.is_empty()) {
        facts.push(format!("agent: {agent}"));
    }
    if let Some(folder) = folder.map(str::trim).filter(|folder| !folder.is_empty()) {
        facts.push(format!("folder: {folder}"));
    }
    let facts = if facts.is_empty() { String::new() } else { format!(" ({})", facts.join(", ")) };
    format!("@thread[{thread_id}] {title}{facts} (you can read it with koko_thread_read and message it with koko_thread_send)")
}

/// Provider-facing text for a [`ContentPart::PullRequestReference`] when the
/// daemon could not expand it further (the daemon's copy carries the live
/// state, or a named problem when the pull request is unreachable).
pub fn pull_request_reference_text(owner: &str, repo: &str, number: u64, url: &str, title: &str) -> String {
    format!("@pr[{owner}/{repo}#{number}] {title} ({url}; read it with `gh pr view {number}` in that repository)")
}

/// Provider-facing text for a [`ContentPart::ThreadMessage`]. Every driver
/// flattens the part through this so agents see one format.
pub fn thread_message_text(
    message_id: MessageId,
    from_thread_id: Option<ThreadId>,
    from_title: &str,
    purpose: ThreadMessagePurpose,
    reply_to: Option<MessageId>,
    body: &str,
) -> String {
    let mut out = match from_thread_id {
        Some(from) => format!("Message from thread \"{from_title}\" ({from}) · {purpose} · id {message_id}"),
        None => format!("Message from Koko · {purpose} · id {message_id}"),
    };
    if let Some(reply_to) = reply_to {
        out.push_str(&format!(" · reply to {reply_to}"));
    }
    out.push_str(":\n");
    out.push_str(body);
    let guidance = match purpose {
        ThreadMessagePurpose::Question => match from_thread_id {
            Some(from) => format!(
                "Reply with koko_thread_send to {from} with purpose \"reply\" and reply_to \"{message_id}\". If you do not, your final message this turn is sent back as the reply."
            ),
            None => String::new(),
        },
        ThreadMessagePurpose::Message | ThreadMessagePurpose::Reply | ThreadMessagePurpose::Warning => {
            "No acknowledgement needed.".to_string()
        }
        ThreadMessagePurpose::Task => String::new(),
    };
    if !guidance.is_empty() {
        out.push_str("\n\n");
        out.push_str(&guidance);
    }
    out
}

/// Provider-facing text for a [`ContentPart::AgentResults`] batch.
pub fn agent_results_text(items: &[AgentResultItem]) -> String {
    agent_results_text_with(items, None)
}

/// Files listed per item in a capped batch.
const CAPPED_FILES_LISTED: usize = 10;

/// `agent_results_text`, or with `cap` (a Coordinator's copy) each item reduced
/// to status, branch, commit and diffstat, the start of its result cut on a
/// sentence boundary, and where to read the rest.
fn agent_results_text_with(items: &[AgentResultItem], cap: Option<usize>) -> String {
    let mut out = format!("Results from {} delegated agent(s):", items.len());
    for item in items {
        let model = item.model.as_deref().unwrap_or("default");
        out.push_str(&format!(
            "\n\n- {} ({}/{}, {}) — {} · task {} · thread {}",
            item.title, item.provider, model, item.role, item.status, item.task_id, item.thread_id
        ));
        match item.workspace {
            DelegationWorkspace::Shared => {
                if item.files_touched.is_empty() {
                    out.push_str("\n  workspace: shared checkout, no files touched");
                } else if cap.is_some() && item.files_touched.len() > CAPPED_FILES_LISTED {
                    out.push_str(&format!(
                        "\n  files touched: {}, +{} more",
                        item.files_touched[..CAPPED_FILES_LISTED].join(", "),
                        item.files_touched.len() - CAPPED_FILES_LISTED
                    ));
                } else {
                    out.push_str(&format!("\n  files touched: {}", item.files_touched.join(", ")));
                }
            }
            DelegationWorkspace::Worktree => {
                let branch = item.branch.as_deref().unwrap_or("(unknown branch)");
                let commit = item.head_commit.as_deref().unwrap_or("(no commit)");
                out.push_str(&format!("\n  branch {branch} at {commit}"));
                if let Some(base) = item.base_commit.as_deref() {
                    out.push_str(&format!(", based on {base}"));
                }
                if let Some(stat) = item.diffstat {
                    out.push_str(&format!(", {} files +{} −{}", stat.files, stat.additions, stat.deletions));
                }
                match (item.base_commit.as_deref(), item.head_commit.as_deref()) {
                    _ if cap.is_some() => out.push_str(&format!(". Merge it with koko_git merge_child {}.", item.thread_id)),
                    (Some(base), Some(head)) => out.push_str(&format!(
                        ". If your checkout is clean, merge the branch with git. Otherwise apply only this agent's changes with `git diff {base}..{head} | git apply --3way`; do not merge the branch, because its first commit is a snapshot of your uncommitted changes."
                    )),
                    _ => out.push_str(". Merge it with git."),
                }
            }
        }
        for conflict in &item.conflicts {
            out.push_str(&format!("\n  conflict: edited {} owned by thread {}", conflict.path, conflict.owner_thread_id));
        }
        if let Some(reason) = item.terminal_reason {
            out.push_str(&format!("\n  Terminal reason: {} ({})", reason.label(), reason.as_str()));
        }
        if item.status != DelegationStatus::Completed
            && let Some(error) = &item.error
        {
            out.push_str("\n  Error: ");
            out.push_str(cap.map_or(error.as_str(), |cap| cut_on_sentence(error, cap).0));
        }
        match (&item.result, &item.error) {
            (Some(result), _) if !result.trim().is_empty() => {
                out.push_str("\n  Result:\n");
                match cap {
                    Some(cap) => {
                        let (shown, cut) = cut_on_sentence(result, cap);
                        out.push_str(shown);
                        if cut {
                            out.push_str(&format!("\n  […cut at {} of {} bytes]", shown.len(), result.len()));
                        }
                    }
                    None => out.push_str(result),
                }
            }
            (_, Some(error)) if item.status == DelegationStatus::Completed => {
                out.push_str("\n  Error: ");
                out.push_str(cap.map_or(error.as_str(), |cap| cut_on_sentence(error, cap).0));
            }
            _ => {}
        }
        if cap.is_some() {
            out.push_str(&format!("\n  Full result: koko_thread_read {}", item.thread_id));
        }
    }
    out.push_str("\n\nIntegrate these results. For another round, delegate again with a full brief.");
    out
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct UserMessage {
    pub parts: Vec<ContentPart>,
}

impl UserMessage {
    pub fn text(text: impl Into<String>) -> Self {
        Self { parts: vec![ContentPart::Text { text: text.into() }] }
    }

    /// Plain-text rendering used for titles and provider prompts.
    pub fn plain_text(&self) -> String {
        let mut out = String::new();
        for p in &self.parts {
            match p {
                ContentPart::Text { text } => out.push_str(text),
                ContentPart::FileMention { path } => {
                    out.push('@');
                    out.push_str(path);
                }
                ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                    out.push_str(&thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()));
                }
                ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                    out.push_str(&pull_request_reference_text(owner, repo, *number, url, title));
                }
                ContentPart::Skill { name, .. } => {
                    out.push('$');
                    out.push_str(name);
                }
                ContentPart::Mention { name, display_name, .. } => {
                    out.push('@');
                    out.push_str(display_name.as_deref().unwrap_or(name));
                }
                ContentPart::ThreadMessage { message_id, from_thread_id, from_title, purpose, reply_to, body } => {
                    out.push_str(&thread_message_text(*message_id, *from_thread_id, from_title, *purpose, *reply_to, body));
                }
                ContentPart::AgentResults { items } => out.push_str(&agent_results_text(items)),
                ContentPart::SystemRow { text, .. } => out.push_str(text),
                ContentPart::Image { .. } | ContentPart::Media { .. } => out.push_str("[image]"),
                ContentPart::Audio { name, .. } => {
                    out.push_str("[audio");
                    if let Some(name) = name {
                        out.push(' ');
                        out.push_str(name);
                    }
                    out.push(']');
                }
                ContentPart::Attachment { name, .. } => {
                    out.push('[');
                    out.push_str(name);
                    out.push(']');
                }
            }
        }
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    Project,
    Repo,
    User,
    System,
    Admin,
    App,
    /// A provider plugin or connector mentioned with `@name` rather than
    /// invoked as a `$skill`.
    Plugin,
    Other,
}

/// One skill the selected provider can invoke in a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SkillInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub path: String,
    pub scope: SkillScope,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Set on a skill listed from another agent's folder (`skills.list` with `include_other_agents`): the home it
    /// lives in. Absent on the selected agent's own skills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<crate::SkillHome>,
    /// The provider plugin this skill comes from or is also installed as (`interfaces` for `interfaces:better-colors`).
    /// On a plugin's own row the scope stays `app`; on a standalone skill whose `SKILL.md` is identical to a plugin's,
    /// `skills.list` lists that one row and sets this. Clients say "Plugin" for it; the skill is still run as a skill.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
}

fn default_true() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    /// The part of `cache_write_tokens` written with a one-hour cache
    /// lifetime, which prices above short-term writes. A subset, never an
    /// addition. Absent on usage recorded before the split was kept.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub cache_write_1h_tokens: u64,
    /// Reasoning tokens, already counted inside `output_tokens`. Stored apart
    /// so the split stays visible without changing the output total.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub reasoning_tokens: u64,
    /// The part of each total spent beyond the main agent loop: subagents,
    /// compaction, and side requests such as a refused model retry. Each
    /// `other_` count is a subset of its total, never an addition to it, so
    /// totals count that work once and the main part is total minus other.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub other_input_tokens: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub other_output_tokens: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub other_cache_read_tokens: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub other_cache_write_tokens: u64,
    /// Some of this usage ran at the agent's fast speed tier, as the agent
    /// reported it (Claude's `usage.speed`). Absent when nothing said so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fast: bool,
}

impl Usage {
    /// Nothing reported in any count.
    pub fn is_zero(&self) -> bool {
        *self == Usage::default()
    }

    pub fn add(&mut self, other: &Usage) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(other.cache_write_tokens);
        self.cache_write_1h_tokens = self.cache_write_1h_tokens.saturating_add(other.cache_write_1h_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        self.other_input_tokens = self.other_input_tokens.saturating_add(other.other_input_tokens);
        self.other_output_tokens = self.other_output_tokens.saturating_add(other.other_output_tokens);
        self.other_cache_read_tokens = self.other_cache_read_tokens.saturating_add(other.other_cache_read_tokens);
        self.other_cache_write_tokens = self.other_cache_write_tokens.saturating_add(other.other_cache_write_tokens);
        self.fast |= other.fast;
    }

    /// Tokens spent beyond the main agent loop, all kinds together.
    pub fn other_tokens(&self) -> u64 {
        self.other_input_tokens
            .saturating_add(self.other_output_tokens)
            .saturating_add(self.other_cache_read_tokens)
            .saturating_add(self.other_cache_write_tokens)
    }
}

/// A durable unit of work started by the provider while handling a thread.
///
/// Providers expose different names for these (subagent, task, background
/// command, monitor). Koko preserves the provider type while normalizing the
/// lifecycle so every client can render the same activity surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTaskKind {
    Agent,
    Process,
    Monitor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTaskStatus {
    Pending,
    Running,
    Waiting,
    Stopping,
    Completed,
    Failed,
    Stopped,
    Interrupted,
}

impl RuntimeTaskStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Pending | Self::Running | Self::Waiting | Self::Stopping)
    }
}

/// Ownership of provider output after it has been normalized by a driver.
/// Root output is eligible for the parent transcript; agent-owned output is
/// retained as activity metadata and must never be promoted to the root answer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventOrigin {
    #[default]
    Root,
    Agent {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_thread_id: Option<String>,
    },
}

impl EventOrigin {
    pub fn is_root(&self) -> bool {
        matches!(self, Self::Root)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RuntimeTaskCapabilities {
    /// The provider exposes a targeted stop operation for this task.
    #[serde(default)]
    pub stop: bool,
    /// The provider can detach this foreground task without interrupting it.
    #[serde(default)]
    pub background: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RuntimeTaskStats {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_uses: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rss_kb: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RuntimeTask {
    /// Provider-stable task, child-thread, tool-call, or process id.
    pub id: String,
    pub thread_id: ThreadId,
    /// Koko turn that launched this task. Background work can outlive it.
    pub origin_turn_id: TurnId,
    /// Event sequence that first anchored this task in the transcript. Older
    /// stored payloads use zero and are repaired by the event projector.
    #[serde(default)]
    pub started_seq: EventSeq,
    /// Sequence of the latest accepted task snapshot. Progress updates change
    /// this value without changing `started_seq` or the row's visual position.
    #[serde(default)]
    pub updated_seq: EventSeq,
    pub kind: RuntimeTaskKind,
    pub status: RuntimeTaskStatus,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    pub backgrounded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(default)]
    pub stats: RuntimeTaskStats,
    #[serde(default)]
    pub capabilities: RuntimeTaskCapabilities,
    pub started_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadActivityState {
    Working,
    Monitoring,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadActivitySummary {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<ThreadActivityState>,
    pub active_agents: u32,
    pub active_processes: u32,
    pub active_monitors: u32,
    /// Running delegated children (Koko delegation, not provider subagents). Clients load a parent's children from this
    /// at startup: a delegated child is no runtime task of its parent, so `active_agents` never counts it.
    #[serde(default)]
    pub active_children: u32,
    /// What this thread's oldest waiting request asks for, if one waits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_request: Option<crate::PendingRequestKind>,
    /// A delegated descendant waits on the user: `question` when any of them asks one, else `approval`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_child_request: Option<crate::PendingRequestKind>,
}

/// A pending or resolved request for the user to approve a tool call.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ApprovalRequest {
    pub id: ApprovalId,
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    /// Provider's tool-call id, when the provider exposes one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    pub tool_name: String,
    /// Provider-native input, rendered by the client (command, file path, diff, ...).
    pub input: Value,
    /// Human-readable one-line summary, e.g. `bash: git status`.
    pub summary: String,
    /// Provider-suggested "always allow" rules the client may offer.
    #[serde(default)]
    pub suggestions: Vec<Value>,
    pub created_at: DateTime<Utc>,
    /// The request's questions in one shape for every harness (see
    /// [`crate::user_input_questions`]); empty when it is not a question.
    /// Older clients keep reading `input`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<crate::UserInputQuestion>,
}

/// `tool_name` of the daemon-raised approval behind the `koko_request_secret`
/// tool. The card asks the user for one secret value; the daemon writes it to a
/// file and never returns, persists or logs it.
///
/// `input` is a [`SecretRequestInput`]. The answer is
/// `ApprovalDecision::Submit { response: {"secret": "<value>"} }` or `Deny`.
/// Stored and broadcast copies of the answer carry [`REDACTED_SECRET`] instead
/// of the value (see [`ApprovalRequest::redacted_decision`]).
pub const SECRET_REQUEST_TOOL: &str = "koko_request_secret";
/// What stored and broadcast copies of a secret answer contain instead of it.
pub const REDACTED_SECRET: &str = "[redacted]";
/// Longest secret, in bytes, the daemon accepts.
pub const MAX_SECRET_BYTES: usize = 16 * 1024;

/// The `input` of a [`SECRET_REQUEST_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SecretRequestInput {
    /// Short name of the secret, shown as the card title.
    pub label: String,
    /// Why the agent needs it, shown as the card body.
    pub reason: String,
    /// The variable the daemon writes, e.g. `STRIPE_KEY`.
    pub env_key: String,
    /// The file it is written to, relative to the thread workspace, e.g. `.env`.
    pub file: String,
    /// The key is already in the file, so saving replaces its current value.
    pub replaces: bool,
    /// Hint for the empty field, if the agent gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

/// `tool_name` of the daemon-raised card behind `koko_html_publish` with
/// `await_answer`: the published visual waits for the reader's answer. Clients
/// draw it as an answer bar under the visual rather than as a card.
///
/// `input` is a [`VisualAnswerInput`]. The answer is
/// `ApprovalDecision::Submit { response: {"answer": <value>, "label": "<words>"} }`
/// (the value matches `input.schema`, at most [`MAX_VISUAL_ANSWER_BYTES`]),
/// `Submit { response: {"reply": "<message>"} }` when the reader typed instead,
/// or `Deny` to skip.
pub const VISUAL_ANSWER_TOOL: &str = "koko_visual_answer";
/// Longest visual answer, in bytes of JSON.
pub const MAX_VISUAL_ANSWER_BYTES: usize = 8 * 1024;

/// The `input` of a [`VISUAL_ANSWER_TOOL`] card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct VisualAnswerInput {
    pub visual_id: uuid::Uuid,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<Value>,
}

/// `tool_name` of the daemon-raised approval behind the `koko_request_pick`
/// tool: the agent asks the user to point at something (an element in the
/// Preview or an inline visual, a file or folder, an image, a window) instead
/// of describing it.
///
/// `input` is a [`PickRequestInput`]. The answer is
/// `ApprovalDecision::Submit { response }` with the picked target (see
/// [`PickKind`] for the shape per kind) or `Deny`.
pub const PICK_REQUEST_TOOL: &str = "koko_request_pick";
/// Largest answer, in bytes of JSON, a pick card may submit.
pub const MAX_PICK_RESPONSE_BYTES: usize = 48 * 1024;

/// What the user is asked to point at, and the `response` object the card submits for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PickKind {
    /// An element in the Preview page. `{selector, tag, text?, box:{x,y,width,height}, html?, page_url?, screenshot_asset?}`.
    PreviewElement,
    /// An element in an inline visual. Same as `preview_element` plus `id` (the element's `data-koko-id`, when it has one).
    VisualElement,
    /// A file in the workspace. `{path}`, workspace-relative.
    File,
    /// A folder in the workspace. `{path}`, workspace-relative (`.` is the workspace itself).
    Folder,
    /// An image the user drops, pastes or chooses. `{asset_id, name}`.
    Image,
    /// A window or screen area the user captures. `{asset_id, app?, title?}`.
    Window,
}

/// The `input` of a [`PICK_REQUEST_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PickRequestInput {
    pub kind: PickKind,
    /// What the agent needs, in a sentence the user can act on.
    pub prompt: String,
}

/// `tool_name` of the daemon-raised approval behind `koko_request_login`: the
/// card "Sign in to GitHub to continue". The sign-in itself runs in the daemon
/// and the card follows it through [`RequestProgress`]; the client drives it
/// with `requests.act` (`browser`, `terminal`, `paste`, `cancel`, `retry`).
///
/// `input` is a [`LoginRequestInput`]. Clients may only answer `Deny` (the
/// decline row); the daemon resolves the card with `Submit { response:
/// {"status": "signed_in", "cli", "account"?} }` once the CLI is signed in.
pub const LOGIN_REQUEST_TOOL: &str = "koko_request_login";
/// `tool_name` of the daemon-raised approval behind `koko askpass`, the
/// helper behind `SUDO_ASKPASS`, `SSH_ASKPASS` and `GIT_ASKPASS`. Always a
/// private card, never answered automatically in any permission mode.
///
/// `input` is a [`PromptRequestInput`]. The answer is `Submit { response:
/// {"secret": "<value>"} }` for a masked prompt, `{"value": "<text>"}` for a
/// visible one (a git username) and `{"confirmed": true|false}` for a yes/no
/// prompt (an SSH host key), or `Deny`. A `secret` is redacted like
/// [`REDACTED_SECRET`] in stored and broadcast copies.
pub const PROMPT_REQUEST_TOOL: &str = "koko_askpass";
/// `tool_name` of the daemon-raised approval behind `koko_request_permission`:
/// the card "Let <app> use the camera". The daemon watches for the grant where
/// the OS lets it; the client drives the rest with `requests.act` (`open`,
/// `check`, `granted`, `stop`). Resolved by the daemon with `Submit { response:
/// {"status": "granted"|"user_confirmed"|...} }`; clients may only `Deny`.
///
/// `input` is a [`PermissionRequestInput`].
pub const PERMISSION_REQUEST_TOOL: &str = "koko_request_permission";
/// Longest askpass answer, in bytes.
pub const MAX_PROMPT_ANSWER_BYTES: usize = 4096;

/// The `input` of a [`LOGIN_REQUEST_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct LoginRequestInput {
    /// The CLI to sign in, e.g. `gh`.
    pub cli: String,
    /// The service's name for the title, e.g. `GitHub`.
    pub service: String,
    /// Why the agent needs it.
    pub reason: String,
    /// The Account line of the card, e.g. "github.com, any account you choose".
    pub account: String,
    /// The Access line (scopes), if the CLI has any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<String>,
    /// What the sign-in changes, without naming a machine: "`gh`, so your terminal uses it too". Clients
    /// that read `machine_id` word the machine themselves.
    pub signs_in: String,
    /// The command that signs in, as the terminal path runs it.
    pub command: String,
    /// The ways offered, in row order: `browser` and `terminal`.
    pub methods: Vec<String>,
    /// The CLI is not in Koko's table; the agent supplied the command.
    #[serde(default)]
    pub custom: bool,
    /// The custom command's check, for a card that words the Signs in line itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify: Option<String>,
    /// The machine whose CLI is signed in: the daemon that runs the sign-in. Absent when it is in no
    /// machine network (it is then the client's own computer, or the one the phone is paired with).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<crate::MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
}

/// The `input` of a [`PROMPT_REQUEST_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PromptRequestInput {
    /// `sudo`, `ssh_passphrase`, `ssh_host_key`, `git_username`, `git_password`,
    /// `web_password`, `web_code` or `other`. The `web_` ones come from browser use:
    /// Koko types the answer into a page and the agent never sees it.
    pub purpose: String,
    /// The prompt exactly as the program printed it (credentials in URLs removed),
    /// or what the page calls the field.
    pub prompt: String,
    /// Mask the field.
    pub secret: bool,
    /// Ask yes or no (an SSH host key). There is no default answer.
    pub confirm: bool,
    /// The command that asked, found by walking parent processes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// The harness's display name, e.g. `Claude Code`.
    pub harness: String,
    /// The host the prompt is about (ssh and git), if the prompt names one. For a
    /// page: exactly where the answer goes, with an unusual port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// An SSH host key's type, e.g. `ED25519`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_type: Option<String>,
    /// An SSH host key's fingerprint, e.g. `SHA256:...`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// The page around the field, when `host` is a frame of another site in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_in: Option<String>,
    /// The connection to `host`, a device on the local network, is not encrypted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unencrypted: bool,
    /// Koko also presses Enter, so the answer signs in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub submits: bool,
    /// 1 for the first ask, 2 when the same command or page asked again (a wrong password).
    pub attempt: u32,
    /// Seconds the helper waits before it fails the command.
    pub wait_seconds: u64,
}

/// The `input` of a [`PERMISSION_REQUEST_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PermissionRequestInput {
    /// `camera`, `microphone`, `screen_recording`, `accessibility`,
    /// `local_network`, `full_disk_access`, `notifications` or `location`.
    pub pane: String,
    /// The app that needs the permission, as the agent named it.
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    /// Where the app is, when Koko found it (for "show in Finder").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_path: Option<String>,
    /// The name the System Settings list shows for the app, read from its
    /// bundle. `None` when Koko could not determine it; clients then show
    /// `app` as the agent named it and do not guess.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list_name: Option<String>,
    /// The app's own icon as a small PNG data URI, read from its bundle.
    /// `None` when it cannot be read; clients show the generic tile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_icon: Option<String>,
    /// Position in a two-grant flow (`also_pane`): 1 or 2 of `steps`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<u32>,
    pub reason: String,
    /// The pane's name as System Settings shows it, e.g. "Privacy & Security › Camera".
    pub pane_label: String,
    /// The `x-apple.systempreferences:` link that opens the pane.
    pub url: String,
    /// The user must add the app to a list (Full Disk Access, Accessibility).
    pub needs_app_added: bool,
    /// The app has to be relaunched once the permission is on.
    pub relaunch: bool,
    /// Koko can see the grant itself; otherwise the user confirms it.
    pub detects: bool,
}

/// How a question card's deadline works (`koko_ask_user` with `default` and
/// `deadline_seconds`). Lives in an `AskUserQuestion` approval's `input` as
/// `deadline`. The daemon answers with the defaults at `ends_at` unless the
/// user pauses (`requests.act` `pause` and `resume`) or holds it (`hold`);
/// the answer then carries `auto: {"at", "waited_seconds"}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct QuestionDeadline {
    /// The question text → the option label chosen when the deadline fires.
    pub defaults: std::collections::BTreeMap<String, String>,
    /// The wait the agent asked for after the user's cap, in seconds.
    pub seconds: u64,
    pub started_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
}

/// What kind of request a [`RequestProgress`] belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Login,
    Permission,
    Question,
    /// A terminal tab a `koko_run_in_terminal` call opened; `approval_id`
    /// is the call's own id and no card exists.
    Terminal,
}

/// Where a request is. Not every phase applies to every kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RequestPhase {
    /// The card is waiting for a choice.
    Asking,
    /// Koko waits for the user to finish elsewhere (browser, terminal, System Settings).
    Waiting,
    /// A login needs the code the page showed (`requests.act` `paste`).
    PasteCode,
    Verifying,
    /// Succeeded; the card stays about 900 ms, then leaves.
    Done,
    /// The attempt ended without success; `error` says why and the rows return.
    Failed,
    /// A permission is still off after the user said or Koko saw otherwise.
    NotGranted,
    /// A question deadline is paused; `remaining_ms` is what is left.
    Paused,
    /// The user chose to wait; no deadline remains.
    Held,
}

/// Live state of a request card, pushed as `requests.progress` and readable
/// with `requests.progress`. Not persisted; the card's approval is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RequestProgress {
    pub approval_id: ApprovalId,
    pub thread_id: ThreadId,
    pub kind: RequestKind,
    pub phase: RequestPhase,
    /// `browser` or `terminal` for a login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// A login's sign-in page, or a permission's System Settings link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// The one-time code the page asks for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    /// The terminal a sign-in or `koko_run_in_terminal` opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<crate::methods::TerminalInfo>,
    /// Who is signed in, once known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// What went wrong, in a sentence that says what to do next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `error` in the shape clients word: a failed attempt's headline, sentence, technical detail and fix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    /// A login's page returns to this loopback port and path on the daemon's machine. A browser on
    /// another computer can't reach it: that computer's daemon catches it (`requests.login.handoff`),
    /// or the user pastes the address the page ended on (`requests.act` `callback`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback: Option<crate::methods::LoginHandoff>,
    /// When the wait ends: a login's timeout or a question's deadline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends_at: Option<DateTime<Utc>>,
    /// Time left while a deadline is paused, in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_ms: Option<u64>,
    pub updated_at: DateTime<Utc>,
}

/// `tool_name` of the daemon-raised approval behind `koko_coordinator_propose_brief`:
/// the card "Save this as the project brief?" holds the Coordinator's proposed
/// text, which the user can edit. This card is the only way agent text reaches
/// the project brief.
///
/// `input` is a [`BriefProposalInput`]. The answer is
/// `ApprovalDecision::Submit { response: {"text": "<the user's final wording>"} }`
/// (non-empty, at most [`MAX_BRIEF_BYTES`]) or `Deny`.
pub const COORDINATOR_BRIEF_TOOL: &str = "koko_coordinator_brief";
/// `tool_name` of the daemon-raised approval behind
/// `koko_coordinator_propose_settings`: the card "Apply these Coordinator
/// settings?" lists each proposed change as old → new, and the user can untick rows.
///
/// `input` is a [`SettingsProposalInput`]. The answer is
/// `ApprovalDecision::Submit { response: {"accepted": ["<change path>", ...]} }`
/// (at least one path from `input.changes`) or `Deny`.
pub const COORDINATOR_SETTINGS_TOOL: &str = "koko_coordinator_settings";
/// `tool_name` of the daemon-raised approval behind
/// `koko_coordinator_propose_note_changes`: the card "Apply N note changes?"
/// lists each proposed append, with the line it retires when it supersedes one, and
/// the user can untick rows.
///
/// `input` is a [`NoteChangesProposalInput`]. The answer is
/// `ApprovalDecision::Submit { response: {"accepted": ["<change path>", ...]} }`
/// (at least one path from `input.changes`) or `Deny`.
pub const COORDINATOR_NOTES_TOOL: &str = "koko_coordinator_notes";
/// Most changes one note-changes proposal may hold.
pub const MAX_NOTE_CHANGES: usize = 30;
/// Longest project brief, in bytes.
pub const MAX_BRIEF_BYTES: usize = 16 * 1024;

/// The `input` of a [`COORDINATOR_BRIEF_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BriefProposalInput {
    /// The proposed brief, markdown.
    pub text: String,
    /// The project already has a brief that saving replaces.
    pub replaces: bool,
}

/// One proposed change in a [`SettingsProposalInput`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SettingChange {
    /// Stable id of the field, and the value `accepted` lists: `lead_autonomy`,
    /// `lead_workspace`, `lead_push_without_asking`, `lead_max_children` or
    /// `role_defaults.<role>` (research, implementation, review, design, test).
    pub path: String,
    /// Short label for the row, e.g. `Autonomy`.
    pub label: String,
    /// The effective value today. Enum fields are their snake_case strings; a
    /// role default is a [`RoleDefault`] object, or `null` when none is set.
    pub old: Value,
    /// The proposed value, in the same shape.
    pub new: Value,
}

/// The `input` of a [`COORDINATOR_SETTINGS_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SettingsProposalInput {
    /// Why the Coordinator proposes these, in its words.
    pub reason: String,
    pub changes: Vec<SettingChange>,
}

/// What one row of a [`NoteChangesProposalInput`] does to its note.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum NoteChangeOp {
    /// Add `text` as a new dated claim.
    Append,
    /// Add `text` and retire the line that holds `supersedes`: it is struck through
    /// and marked superseded.
    Supersede,
}

/// One proposed change in a [`NoteChangesProposalInput`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NoteChange {
    /// Stable id of the row, and the value `accepted` lists. The daemon numbers rows from 1.
    pub path: String,
    pub note_id: crate::methods::NoteId,
    /// The note's title, for the row.
    pub note_title: String,
    pub op: NoteChangeOp,
    /// The markdown added to the note, a dated claim.
    pub text: String,
    /// For `Supersede`: the exact line (or the part of it) that is retired.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes: Option<String>,
    /// Sets the note's category when it has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<crate::methods::NoteCategory>,
}

/// The `input` of a [`COORDINATOR_NOTES_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NoteChangesProposalInput {
    /// Why the Coordinator proposes these, in its words.
    pub reason: String,
    pub changes: Vec<NoteChange>,
}

/// Whether an approval with this `tool_name` asks the user a question or for
/// input, rather than for permission to run a tool.
pub fn is_user_input_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "AskUserQuestion"
            | SECRET_REQUEST_TOOL
            | VISUAL_ANSWER_TOOL
            | PICK_REQUEST_TOOL
            | LOGIN_REQUEST_TOOL
            | PROMPT_REQUEST_TOOL
            | PERMISSION_REQUEST_TOOL
            | COORDINATOR_BRIEF_TOOL
            | COORDINATOR_SETTINGS_TOOL
            | COORDINATOR_NOTES_TOOL
            | crate::PROJECT_PROVISION_TOOL
            | "request_user_input"
            | "opencode_question"
            | crate::CURSOR_QUESTION_TOOL
            | "mcp_elicitation"
            | crate::ACP_ELICITATION_TOOL
            | "ui_select"
            | "ui_confirm"
            | "ui_input"
            | "ui_editor"
    )
}

impl ApprovalRequest {
    /// Whether `decision` approves this request as the provider's own
    /// plan-approval prompt, in the exact form the provider presented:
    /// an `ExitPlanMode` card allowed, or a structured exit-plan question
    /// (marked `koko_plan_exit` by the driver that read the provider's
    /// form) answered with its approval option and nothing else. Refining,
    /// cancelling, a malformed form (duplicate option ids or labels), or
    /// any other question is not a plan approval.
    pub fn is_plan_approval(&self, decision: &ApprovalDecision) -> bool {
        match self.tool_name.as_str() {
            "ExitPlanMode" => matches!(decision, ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways),
            "AskUserQuestion" => {
                let ApprovalDecision::Submit { response } = decision else { return false };
                let Some(exit) = self.input.get("koko_plan_exit") else { return false };
                let Some(approve_id) = exit.get("approve_option_id").and_then(Value::as_str) else { return false };
                let Some(options) = exit.get("options").and_then(Value::as_array) else { return false };
                let mut ids = std::collections::HashSet::new();
                let mut labels = std::collections::HashSet::new();
                let mut approve_label = None;
                for option in options {
                    let (Some(id), Some(label)) = (option.get("id").and_then(Value::as_str), option.get("label").and_then(Value::as_str))
                    else {
                        return false;
                    };
                    if !ids.insert(id) || !labels.insert(label) {
                        return false;
                    }
                    if id == approve_id {
                        approve_label = Some(label);
                    }
                }
                let Some(approve_label) = approve_label else { return false };
                if options.len() < 2 {
                    return false;
                }
                // The question the person saw must be the marked form: one
                // question whose option labels are the provider's, in order.
                let Some(questions) = self.input.get("questions").and_then(Value::as_array) else { return false };
                let [question] = questions.as_slice() else { return false };
                let Some(text) = question.get("question").and_then(Value::as_str) else { return false };
                let shown: Vec<Option<&str>> = question
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|options| options.iter().map(|option| option.get("label").and_then(Value::as_str)).collect())
                    .unwrap_or_default();
                let presented: Vec<Option<&str>> = options.iter().map(|option| option.get("label").and_then(Value::as_str)).collect();
                if shown != presented {
                    return false;
                }
                // The answer is the approval option alone, by label or id.
                let answer = response.get("answers").and_then(|answers| answers.get(text));
                match answer {
                    Some(Value::String(answer)) => answer == approve_label || answer == approve_id,
                    Some(Value::Array(answers)) => {
                        answers.len() == 1 && answers[0].as_str().is_some_and(|answer| answer == approve_label || answer == approve_id)
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }

    pub fn is_user_input(&self) -> bool {
        is_user_input_tool(&self.tool_name)
    }

    pub fn validate_decision(&self, decision: &ApprovalDecision) -> Result<(), String> {
        let ApprovalDecision::Submit { response } = decision else {
            return if self.is_user_input() && !matches!(decision, ApprovalDecision::Deny { .. }) {
                Err("This request needs an answer. Submit a response or decline.".into())
            } else {
                Ok(())
            };
        };
        let invalid = || "The response does not match this request. Check the answers and try again.".to_string();
        match self.tool_name.as_str() {
            "AskUserQuestion" | "request_user_input" | "opencode_question" => {
                let questions = self.input.get("questions").and_then(Value::as_array).ok_or_else(invalid)?;
                for (index, question) in questions.iter().enumerate() {
                    let answer = if self.tool_name == "AskUserQuestion" {
                        response.get("answers").and_then(|a| a.get(question.get("question").and_then(Value::as_str).unwrap_or("")))
                    } else if self.tool_name == "request_user_input" {
                        response
                            .get("answers")
                            .and_then(|a| a.get(question.get("id").and_then(Value::as_str).unwrap_or("")))
                            .and_then(|a| a.get("answers"))
                    } else {
                        response.get("answers").and_then(|a| a.get(index))
                    };
                    let valid = if self.tool_name == "AskUserQuestion" {
                        // A multi-select answer is a list of labels; Claude also takes the older comma-joined text.
                        answer.is_some_and(|answer| match answer {
                            Value::String(s) => !s.trim().is_empty(),
                            Value::Array(items) => {
                                !items.is_empty() && items.iter().all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                            }
                            _ => false,
                        })
                    } else {
                        answer
                            .and_then(Value::as_array)
                            .is_some_and(|a| !a.is_empty() && a.iter().all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty())))
                    };
                    if !valid {
                        return Err(invalid());
                    }
                }
            }
            crate::CURSOR_QUESTION_TOOL => {
                let questions = self.user_input_questions();
                let answers = response.get("answers").and_then(Value::as_array).ok_or_else(invalid)?;
                for question in &questions {
                    let chosen = answers
                        .iter()
                        .find(|answer| answer.get("questionId").and_then(Value::as_str) == Some(question.id.as_str()))
                        .and_then(|answer| answer.get("selectedOptionIds"))
                        .and_then(Value::as_array)
                        .ok_or_else(invalid)?;
                    let known = |id: &Value| {
                        question.options.iter().any(|option| Some(option.value.as_deref().unwrap_or(&option.label)) == id.as_str())
                    };
                    if chosen.is_empty() || (!question.multi_select && chosen.len() > 1) || !chosen.iter().all(known) {
                        return Err(invalid());
                    }
                }
            }
            "ui_confirm" => {
                if !response.get("confirmed").is_some_and(Value::is_boolean) {
                    return Err(invalid());
                }
            }
            "ui_input" | "ui_editor" => {
                if !response.get("value").is_some_and(Value::is_string) {
                    return Err(invalid());
                }
            }
            "ui_select" => {
                if !response
                    .get("value")
                    .is_some_and(|value| self.input.get("options").and_then(Value::as_array).is_some_and(|options| options.contains(value)))
                {
                    return Err(invalid());
                }
            }
            "mcp_elicitation" | crate::ACP_ELICITATION_TOOL => {
                if response.get("action").and_then(Value::as_str) != Some("accept") {
                    return Err(invalid());
                }
                if self.input.get("mode").and_then(Value::as_str) != Some("url") {
                    let content = response.get("content").filter(|v| v.is_object()).ok_or_else(invalid)?;
                    let schema = self.input.get("requestedSchema").or_else(|| self.input.get("requested_schema")).ok_or_else(invalid)?;
                    // A folded companion answer stands for its choice field:
                    // with custom text present, the field may carry that text
                    // (or the other sentinel) instead of a listed choice, and
                    // the companion alone satisfies a required choice.
                    let mut schema = schema.clone();
                    if self.tool_name == crate::ACP_ELICITATION_TOOL {
                        let companions: Vec<(String, String)> = schema
                            .get("properties")
                            .and_then(Value::as_object)
                            .map(|properties| {
                                properties
                                    .keys()
                                    .filter_map(|key| {
                                        ["_custom_text", "_other_text", "_custom", "_other"]
                                            .iter()
                                            .find_map(|suffix| key.strip_suffix(suffix))
                                            .filter(|base| properties.contains_key(*base))
                                            .map(|base| (base.to_owned(), key.clone()))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        for (base, companion) in companions {
                            let answered = content.get(&companion).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty());
                            if !answered {
                                continue;
                            }
                            if let Some(spec) = schema
                                .get_mut("properties")
                                .and_then(Value::as_object_mut)
                                .and_then(|properties| properties.get_mut(&base))
                                .and_then(Value::as_object_mut)
                            {
                                spec.remove("enum");
                                spec.remove("oneOf");
                                spec.remove("anyOf");
                            }
                            if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
                                required.retain(|key| key.as_str() != Some(base.as_str()));
                            }
                        }
                    }
                    validate_form_value(&schema, content)?;
                }
            }
            SECRET_REQUEST_TOOL => {
                let secret = response.get("secret").and_then(Value::as_str);
                if !secret.is_some_and(|secret| !secret.is_empty() && secret.len() <= MAX_SECRET_BYTES && !secret.contains('\0')) {
                    return Err(format!("Enter a value of up to {} KiB, or decline.", MAX_SECRET_BYTES / 1024));
                }
            }
            VISUAL_ANSWER_TOOL => {
                if let Some(reply) = response.get("reply") {
                    if !reply.as_str().is_some_and(|reply| !reply.trim().is_empty() && reply.len() <= 64 * 1024) {
                        return Err("Write a reply, or skip.".into());
                    }
                    return Ok(());
                }
                let answer = response.get("answer").filter(|answer| !answer.is_null()).ok_or_else(invalid)?;
                if serde_json::to_vec(answer).map_or(true, |bytes| bytes.len() > MAX_VISUAL_ANSWER_BYTES) {
                    return Err(format!("The answer is larger than {} KiB. Choose again in the visual.", MAX_VISUAL_ANSWER_BYTES / 1024));
                }
                if response.get("label").is_some_and(|label| !label.as_str().is_some_and(|label| label.chars().count() <= 200)) {
                    return Err(invalid());
                }
                if let Some(schema) = self.input.get("schema").filter(|schema| schema.is_object()) {
                    validate_answer_value(schema, answer)?;
                }
            }
            PICK_REQUEST_TOOL => {
                let small = serde_json::to_vec(response).is_ok_and(|bytes| bytes.len() <= MAX_PICK_RESPONSE_BYTES);
                if !(response.is_object() && small) {
                    return Err("Pick something again, or decline.".into());
                }
            }
            PROMPT_REQUEST_TOOL => {
                let text = |key: &str| response.get(key).and_then(Value::as_str);
                let valid = if self.input.get("confirm").and_then(Value::as_bool) == Some(true) {
                    response.get("confirmed").is_some_and(Value::is_boolean)
                } else if self.input.get("secret").and_then(Value::as_bool) == Some(true) {
                    text("secret")
                        .is_some_and(|secret| !secret.is_empty() && secret.len() <= MAX_PROMPT_ANSWER_BYTES && !secret.contains('\0'))
                } else {
                    text("value").is_some_and(|value| value.len() <= MAX_PROMPT_ANSWER_BYTES && !value.contains('\0'))
                };
                if !valid {
                    return Err("Enter an answer, or cancel.".into());
                }
            }
            // The daemon resolves these cards; a client can only decline them.
            LOGIN_REQUEST_TOOL | PERMISSION_REQUEST_TOOL => return Err("Use the card's buttons, or decline.".into()),
            COORDINATOR_BRIEF_TOOL => {
                let text = response.get("text").and_then(Value::as_str).map(str::trim);
                if !text.is_some_and(|text| !text.is_empty() && text.len() <= MAX_BRIEF_BYTES) {
                    return Err(format!("Write a brief of up to {} KiB, or decline.", MAX_BRIEF_BYTES / 1024));
                }
            }
            COORDINATOR_NOTES_TOOL => {
                let known: Vec<&str> = self
                    .input
                    .get("changes")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|change| change.get("path").and_then(Value::as_str))
                    .collect();
                let accepted = response.get("accepted").and_then(Value::as_array);
                let valid = accepted.is_some_and(|accepted| {
                    !accepted.is_empty() && accepted.iter().all(|path| path.as_str().is_some_and(|path| known.contains(&path)))
                });
                if !valid {
                    return Err("Keep at least one change ticked, or decline.".into());
                }
            }
            COORDINATOR_SETTINGS_TOOL => {
                let known: Vec<&str> = self
                    .input
                    .get("changes")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|change| change.get("path").and_then(Value::as_str))
                    .collect();
                let accepted = response.get("accepted").and_then(Value::as_array);
                let valid = accepted.is_some_and(|accepted| {
                    !accepted.is_empty() && accepted.iter().all(|path| path.as_str().is_some_and(|path| known.contains(&path)))
                });
                if !valid {
                    return Err("Keep at least one change ticked, or decline.".into());
                }
            }
            crate::PROJECT_PROVISION_TOOL => {
                let path = response.get("path").and_then(Value::as_str).map(str::trim);
                if !path.is_some_and(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0')) {
                    return Err("Choose a folder on that machine, or cancel.".into());
                }
                let known: Vec<&str> = self
                    .input
                    .pointer("/plan/env_files")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|file| file.get("path").and_then(Value::as_str))
                    .collect();
                let files = response.get("env_files").and_then(Value::as_array);
                if !files.is_some_and(|files| files.iter().all(|file| file.as_str().is_some_and(|file| known.contains(&file)))) {
                    return Err(invalid());
                }
            }
            // Koko's computer-use and browser-use consent: `{"scope":"always"}` remembers the app or site.
            "koko_computer_use" | "koko_browser_use" => {
                if response.get("scope").and_then(Value::as_str) != Some("always") {
                    return Err(invalid());
                }
            }
            _ => return Err("This request needs a permission decision.".into()),
        }
        Ok(())
    }
}

impl ApprovalRequest {
    /// The decision as it may be stored, broadcast or logged. Secret answers
    /// (a [`SECRET_REQUEST_TOOL`] value, Codex `request_user_input` answers
    /// to questions marked `isSecret`, and MCP elicitation form values for
    /// fields [`is_secret_elicitation_field`] marks secret) are replaced by
    /// [`REDACTED_SECRET`]; everything else is returned unchanged. Only the
    /// live delivery to the waiting tool or provider may use the original.
    pub fn redacted_decision(&self, decision: &ApprovalDecision) -> ApprovalDecision {
        let ApprovalDecision::Submit { response } = decision else { return decision.clone() };
        match self.tool_name.as_str() {
            SECRET_REQUEST_TOOL => ApprovalDecision::Submit { response: serde_json::json!({ "secret": REDACTED_SECRET }) },
            PROMPT_REQUEST_TOOL if response.get("secret").is_some() => {
                ApprovalDecision::Submit { response: serde_json::json!({ "secret": REDACTED_SECRET }) }
            }
            "mcp_elicitation" | crate::ACP_ELICITATION_TOOL => {
                let mut response = response.clone();
                let schema = self.input.get("requestedSchema").or_else(|| self.input.get("requested_schema"));
                match schema {
                    Some(schema) => {
                        if let Some(content) = response.get_mut("content").and_then(Value::as_object_mut) {
                            redact_form_content(schema, content);
                            // A folded companion carries its choice field's
                            // custom text, so it shares that field's secrecy.
                            let secrets = secret_elicitation_fields(schema);
                            for (key, value) in content.iter_mut() {
                                let base =
                                    ["_custom_text", "_other_text", "_custom", "_other"].iter().find_map(|suffix| key.strip_suffix(suffix));
                                if base.is_some_and(|base| secrets.iter().any(|secret| secret == base)) {
                                    *value = Value::String(REDACTED_SECRET.into());
                                }
                            }
                        }
                        // A normalized-answers copy never reaches storage (the daemon
                        // turns it into the form response first), but redact it too so
                        // no stored copy can carry a secret field's value.
                        let secrets = secret_elicitation_fields(schema);
                        if let Some(answers) = response.get_mut(crate::NORMALIZED_ANSWERS_KEY).and_then(Value::as_array_mut) {
                            for answer in answers.iter_mut() {
                                if answer.get("id").and_then(Value::as_str).is_some_and(|id| secrets.iter().any(|key| key == id)) {
                                    *answer = serde_json::json!({ "id": answer["id"], "answers": [REDACTED_SECRET] });
                                }
                            }
                        }
                    }
                    // No schema to judge by: a form answer with content cannot be
                    // shown safe, so every value is replaced.
                    None => {
                        if let Some(content) = response.get_mut("content").and_then(Value::as_object_mut) {
                            for value in content.values_mut() {
                                *value = Value::String(REDACTED_SECRET.into());
                            }
                        }
                    }
                }
                ApprovalDecision::Submit { response }
            }
            "request_user_input" => {
                let secret_ids: Vec<&str> = self
                    .input
                    .get("questions")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|question| question.get("isSecret").and_then(Value::as_bool) == Some(true))
                    .filter_map(|question| question.get("id").and_then(Value::as_str))
                    .collect();
                let mut response = response.clone();
                if let Some(answers) = response.get_mut("answers").and_then(Value::as_object_mut) {
                    for (id, answer) in answers.iter_mut() {
                        if secret_ids.contains(&id.as_str()) {
                            *answer = serde_json::json!({ "answers": [REDACTED_SECRET] });
                        }
                    }
                }
                ApprovalDecision::Submit { response }
            }
            _ => decision.clone(),
        }
    }

    /// The request as it may be stored, broadcast or shown on any surface.
    /// Credential values in the tool input, the summary, the suggestions and
    /// the questions are replaced by [`REDACTED_SECRET`]; names, structure
    /// and the rest of a command stay readable, so the person can still see
    /// what they are approving. Only the live delivery to the waiting tool
    /// or provider uses the original input, which the daemon never needs
    /// from this copy: it answers by id.
    pub fn redacted_detail(&self) -> Self {
        let mut out = self.clone();
        out.summary = redact_approval_text(&out.summary);
        out.input = redact_approval_value(&out.input, false);
        out.suggestions = out.suggestions.iter().map(|value| redact_approval_value(value, false)).collect();
        for question in &mut out.questions {
            question.id = redact_approval_text(&question.id);
            question.question = redact_approval_text(&question.question);
            if let Some(header) = &mut question.header {
                *header = redact_approval_text(header);
            }
            for option in &mut question.options {
                option.label = redact_approval_text(&option.label);
                if let Some(description) = &mut option.description {
                    *description = redact_approval_text(description);
                }
                if let Some(preview) = &mut option.preview {
                    *preview = redact_approval_text(preview);
                }
                if let Some(value) = &mut option.value {
                    *value = redact_approval_text(value);
                }
            }
        }
        out
    }
}

/// Words of a field name: camelCase, snake_case, kebab-case, and spaces all split.
fn secret_name_words(name: &str) -> Vec<String> {
    let mut spaced = String::with_capacity(name.len() + 4);
    let chars: Vec<char> = name.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            let prev = chars[i - 1];
            let next_is_lower = chars.get(i + 1).is_some_and(|next| next.is_ascii_lowercase());
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() || (prev.is_ascii_uppercase() && next_is_lower) {
                spaced.push(' ');
            }
        }
        spaced.push(*c);
    }
    spaced.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| !word.is_empty()).map(str::to_owned).collect()
}

const SECRET_WORDS: &[&str] =
    &["password", "passwords", "passwd", "passphrase", "secret", "secrets", "token", "tokens", "credential", "credentials"];
const SECRET_KEY_PAIRS: &[(&str, &str)] = &[("api", "key"), ("private", "key"), ("access", "key")];
const SECRET_JOINED: &[&str] = &["apikey", "privatekey", "accesskey"];

fn name_signals_secret(name: &str) -> bool {
    let words = secret_name_words(name);
    if words.iter().any(|word| SECRET_WORDS.contains(&word.as_str()) || SECRET_JOINED.contains(&word.as_str())) {
        return true;
    }
    SECRET_KEY_PAIRS.iter().any(|(a, b)| words.windows(2).any(|pair| pair[0] == *a && pair[1] == *b))
}

/// Description signal: clear secret phrases. A bare "token" needs a qualifier, so "token count" stays plain.
fn description_signals_secret(description: &str) -> bool {
    let words = secret_name_words(description);
    let has = |word: &str| words.iter().any(|w| w == word);
    let pair = |a: &str, b: &str| words.windows(2).any(|pair| pair[0] == a && pair[1] == b);
    if ["password", "passwords", "passwd", "passphrase", "credential", "credentials", "secret", "secrets"].iter().any(|word| has(word)) {
        return true;
    }
    if SECRET_JOINED.iter().any(|word| has(word)) || SECRET_KEY_PAIRS.iter().any(|(a, b)| pair(a, b)) {
        return true;
    }
    ["auth", "access", "bearer", "session", "refresh", "api", "personal"]
        .iter()
        .any(|qualifier| pair(qualifier, "token") || pair(qualifier, "tokens"))
}

/// Whether an MCP elicitation field holds a secret: a string field whose schema
/// declares `format: "password"` (or `writeOnly`), or whose key, title, or
/// description clearly names a password, secret, token, API key, or credential.
/// Mirrors `isSecretElicitationField` in the TypeScript client; keep them in step.
/// Ordinary fields (name, email, URL, date, username) are not secrets.
pub fn is_secret_elicitation_field(key: &str, spec: &Value) -> bool {
    let field = |name: &str| spec.get(name).and_then(Value::as_str).unwrap_or("");
    let kind = field("type");
    if !kind.is_empty() && kind != "string" {
        return false;
    }
    if field("format").eq_ignore_ascii_case("password") || spec.get("writeOnly").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if spec.get("enum").is_some_and(Value::is_array) || spec.get("oneOf").is_some_and(Value::is_array) {
        return false;
    }
    name_signals_secret(key) || name_signals_secret(field("title")) || description_signals_secret(field("description"))
}

/// The secret field keys of an elicitation `requestedSchema`, in schema order.
pub fn secret_elicitation_fields(schema: &Value) -> Vec<String> {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .map(|properties| {
            properties.iter().filter(|(key, spec)| is_secret_elicitation_field(key, spec)).map(|(key, _)| key.clone()).collect()
        })
        .unwrap_or_default()
}

/// Replace secret values in a form `content` object with [`REDACTED_SECRET`],
/// following `schema` into nested objects. A content key the schema does not
/// declare is judged by its name alone.
fn redact_form_content(schema: &Value, content: &mut serde_json::Map<String, Value>) {
    let properties = schema.get("properties").and_then(Value::as_object);
    for (key, value) in content.iter_mut() {
        let spec = properties.and_then(|properties| properties.get(key));
        match spec {
            Some(spec) if is_secret_elicitation_field(key, spec) => *value = Value::String(REDACTED_SECRET.into()),
            Some(spec) => {
                if let Some(nested) = value.as_object_mut() {
                    redact_form_content(spec, nested);
                }
            }
            None if name_signals_secret(key) => *value = Value::String(REDACTED_SECRET.into()),
            None => {}
        }
    }
}

/// Whether a key names a credential value: the secret words above, plus the
/// header and session names tool input carries (`Authorization`, `Cookie`,
/// `session_key`, `signing_key`). A bare `key` does not count: `env_key`
/// holds a variable's name, not its value.
fn credential_key(name: &str) -> bool {
    if name_signals_secret(name) {
        return true;
    }
    let words = secret_name_words(name);
    if words
        .iter()
        .any(|word| matches!(word.as_str(), "authorization" | "authentication" | "cookie" | "cookies" | "bearer" | "pwd" | "auth"))
    {
        return true;
    }
    if ["session", "signing", "encryption", "secret"].iter().any(|first| words.windows(2).any(|pair| pair[0] == *first && pair[1] == "key"))
    {
        return true;
    }
    let joined = words.concat();
    matches!(
        joined.as_str(),
        "setcookie"
            | "authtoken"
            | "accesstoken"
            | "refreshtoken"
            | "sessionkey"
            | "signingkey"
            | "encryptionkey"
            | "clientsecret"
            | "secretkey"
    )
}

/// An `env`/`environment` object: variable names are kept, every value is
/// replaced, whatever the variable is called.
fn env_container(name: &str) -> bool {
    matches!(secret_name_words(name).concat().as_str(), "env" | "environment" | "envvars" | "environmentvariables")
}

/// A `SCREAMING_SNAKE` name, the environment-variable shape.
fn env_name(name: &str) -> bool {
    name.len() >= 2
        && name.chars().next().is_some_and(|c| c.is_ascii_uppercase() || c == '_')
        && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// One tool-input value with credential values replaced. `sensitive` means
/// the value sits under a credential-named key whose shape is a schema or a
/// container: descriptive fields (`type`, `title`) stay, while the fields
/// that carry a value (`default`, `example`, `const`, `enum`, `value`) go.
fn redact_approval_value(value: &Value, sensitive: bool) -> Value {
    match value {
        Value::String(text) => Value::String(if sensitive { REDACTED_SECRET.into() } else { redact_approval_text(text) }),
        Value::Number(_) | Value::Bool(_) | Value::Null => {
            if sensitive && !value.is_boolean() && !value.is_null() {
                Value::String(REDACTED_SECRET.into())
            } else {
                value.clone()
            }
        }
        Value::Array(items) => {
            // An environment tuple: ["NAME", value]. The name stays.
            if items.len() == 2
                && let Some(name) = items[0].as_str()
                && (env_name(name) || credential_key(name))
            {
                return Value::Array(vec![items[0].clone(), Value::String(REDACTED_SECRET.into())]);
            }
            let mut out = Vec::with_capacity(items.len());
            let mut redact_next = false;
            for item in items {
                if redact_next {
                    out.push(Value::String(REDACTED_SECRET.into()));
                    redact_next = false;
                    continue;
                }
                // An argv flag that takes a credential as the next word:
                // ["--api-key", value]. The flag stays readable.
                if let Some(flag) = item.as_str()
                    && flag.starts_with('-')
                    && credential_key(flag.trim_start_matches('-'))
                {
                    redact_next = true;
                }
                out.push(redact_approval_value(item, sensitive));
            }
            Value::Array(out)
        }
        Value::Object(object) => {
            // A {name|key, value} pair naming a credential or an environment
            // variable: keep the name, replace the value.
            let pair_name = ["name", "key"].iter().find_map(|field| object.get(*field).and_then(Value::as_str));
            let pair_sensitive = pair_name.is_some_and(|name| env_name(name) || credential_key(name));
            let mut out = serde_json::Map::with_capacity(object.len());
            for (key, value) in object {
                let cleaned = if pair_sensitive && key == "value" {
                    Value::String(REDACTED_SECRET.into())
                } else if env_container(key) {
                    match value {
                        Value::Object(vars) => {
                            Value::Object(vars.keys().map(|name| (name.clone(), Value::String(REDACTED_SECRET.into()))).collect())
                        }
                        other => redact_approval_value(other, sensitive),
                    }
                } else if sensitive && matches!(key.as_str(), "default" | "example" | "const" | "enum" | "value") {
                    redact_approval_value(value, true)
                } else if credential_key(key) {
                    match value {
                        // A schema or container under a credential name keeps
                        // its shape; only its value-carrying fields go.
                        Value::Object(_) | Value::Array(_) => redact_approval_value(value, true),
                        // A flag or a count is not a credential: `secret: true`
                        // marks a masked prompt, `token_count` is a size.
                        Value::Bool(_) | Value::Null => value.clone(),
                        Value::Number(_)
                            if !matches!(
                                secret_name_words(key).concat().as_str(),
                                "password" | "passwd" | "pwd" | "pin" | "passphrase"
                            ) =>
                        {
                            value.clone()
                        }
                        _ => Value::String(REDACTED_SECRET.into()),
                    }
                } else {
                    redact_approval_value(value, sensitive && matches!(key.as_str(), "properties" | "items"))
                };
                out.insert(key.clone(), cleaned);
            }
            Value::Object(out)
        }
    }
}

/// Free text (a command, a summary, a diff, a question) with credential
/// values replaced and everything else left as written: no truncation, so
/// what is being approved stays readable.
fn redact_approval_text(text: &str) -> String {
    let out = redact_private_keys(text);
    let out = redact_url_credentials(&out);
    let out = redact_bearer_values(&out);
    let out = redact_assignments(&out);
    redact_known_tokens(&out)
}

fn redact_private_keys(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let Some(start) = rest.find("-----BEGIN") else {
            out.push_str(rest);
            return out;
        };
        let Some(header_end) = rest[start..].find("PRIVATE KEY-----") else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..start]);
        out.push_str(REDACTED_SECRET);
        let after_header = start + header_end + "PRIVATE KEY-----".len();
        rest = match rest[after_header..].find("-----END") {
            Some(end) => match rest[after_header + end..].find("-----") {
                Some(close) => &rest[after_header + end + close + 5..],
                None => "",
            },
            None => "",
        };
    }
}

/// `scheme://user:password@host` and `scheme://token@host`: the userinfo
/// goes, the host and path stay. Query values are assignments and are
/// handled there (`?token=...`).
fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let Some(scheme_end) = rest.find("://") else {
            out.push_str(rest);
            return out;
        };
        let authority_start = scheme_end + 3;
        let authority = &rest[authority_start..];
        let authority_len = authority.find(['/', '?', '#', ' ', '\t', '\n', '"', '\'', '<', '>', ')', ']']).unwrap_or(authority.len());
        let authority = &authority[..authority_len];
        match authority.rfind('@') {
            Some(at) if at > 0 => {
                out.push_str(&rest[..authority_start]);
                out.push_str(REDACTED_SECRET);
                rest = &rest[authority_start + at..];
            }
            _ => {
                out.push_str(&rest[..authority_start]);
                rest = &rest[authority_start..];
            }
        }
    }
}

/// `Bearer <value>` / `Basic <value>`: the scheme stays, the value goes.
/// A short plain word after the scheme is prose, not a credential.
fn redact_bearer_values(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let lower = rest.to_ascii_lowercase();
        let found = ["bearer ", "basic "].iter().filter_map(|word| lower.find(word).map(|at| (at, word.len()))).min_by_key(|(at, _)| *at);
        let Some((at, word_len)) = found else {
            out.push_str(rest);
            return out;
        };
        let value_start = at + word_len;
        let value = &rest[value_start..];
        let value_len = value
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '+' | '/' | '=' | '-'))
            .map(char::len_utf8)
            .sum::<usize>();
        let candidate = &value[..value_len];
        let credential_shaped = value_len >= 8
            || (value_len >= 4 && candidate.chars().any(|c| c.is_ascii_digit() || matches!(c, '.' | '_' | '-' | '+' | '/' | '=')));
        out.push_str(&rest[..value_start]);
        if credential_shaped {
            out.push_str(REDACTED_SECRET);
            rest = &rest[value_start + value_len..];
        } else {
            rest = &rest[value_start..];
        }
    }
}

/// `NAME=value`, `name: value`, `"name": "value"` and `--flag value`
/// assignments whose name marks a credential. The name and the shape stay;
/// only the value goes. A `Cookie:` header's whole value goes, pairs and
/// all, to the end of its line or quote.
fn redact_assignments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        let boundary = index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_');
        // Optional leading dashes (a flag) or a quote (a JSON key).
        let mut key_start = index;
        while key_start < bytes.len() && bytes[key_start] == b'-' && key_start - index < 2 {
            key_start += 1;
        }
        let quote = if key_start == index && matches!(bytes[index], b'"' | b'\'') { Some(bytes[index]) } else { None };
        if quote.is_some() {
            key_start += 1;
        }
        if boundary && key_start < bytes.len() && (bytes[key_start].is_ascii_alphabetic() || bytes[key_start] == b'_') {
            let mut key_end = key_start;
            while key_end < bytes.len() && (bytes[key_end].is_ascii_alphanumeric() || matches!(bytes[key_end], b'_' | b'-' | b'.')) {
                key_end += 1;
            }
            let key = &text[key_start..key_end];
            let mut cursor = key_end;
            if let Some(quote) = quote
                && cursor < bytes.len()
                && bytes[cursor] == quote
            {
                cursor += 1;
            }
            let mut separator = cursor;
            while separator < bytes.len() && matches!(bytes[separator], b' ' | b'\t') {
                separator += 1;
            }
            let flagged = key_start > index && quote.is_none();
            let separated = separator < bytes.len() && (matches!(bytes[separator], b'=' | b':') || (flagged && separator > cursor));
            if separated && credential_key(key) {
                let mut value_start = if matches!(bytes[separator], b'=' | b':') { separator + 1 } else { separator };
                while value_start < bytes.len() && matches!(bytes[value_start], b' ' | b'\t') {
                    value_start += 1;
                }
                // A cookie header carries every pair on the line.
                if secret_name_words(key).concat() == "cookie" || secret_name_words(key).concat() == "setcookie" {
                    let mut value_end = value_start;
                    while value_end < bytes.len() && !matches!(bytes[value_end], b'\n' | b'\r' | b'"' | b'\'') {
                        value_end += 1;
                    }
                    if value_end > value_start {
                        out.push_str(&text[index..value_start]);
                        out.push_str(REDACTED_SECRET);
                        index = value_end;
                        continue;
                    }
                }
                let value_quote = (value_start < bytes.len() && matches!(bytes[value_start], b'"' | b'\'')).then(|| bytes[value_start]);
                let value_begin = if value_quote.is_some() { value_start + 1 } else { value_start };
                // A value already redacted by an earlier pass is one
                // placeholder, closing bracket and all: redaction is
                // idempotent, so a stored copy read back never grows one.
                let mut value_end =
                    if text[value_begin..].starts_with(REDACTED_SECRET) { value_begin + REDACTED_SECRET.len() } else { value_begin };
                while value_end < bytes.len() {
                    let byte = bytes[value_end];
                    if Some(byte) == value_quote {
                        break;
                    }
                    if value_quote.is_none()
                        && matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b',' | b';' | b'&' | b'}' | b']' | b')')
                    {
                        break;
                    }
                    value_end += 1;
                }
                // `Bearer`/`Basic` as the value is the bearer pass's shape:
                // leave the scheme for it rather than eating it here.
                let value = &text[value_begin..value_end];
                if value_end > value_begin && !value.eq_ignore_ascii_case("bearer") && !value.eq_ignore_ascii_case("basic") {
                    out.push_str(&text[index..value_begin]);
                    out.push_str(REDACTED_SECRET);
                    index = value_end;
                    continue;
                }
            }
        }
        let ch_len = text[index..].chars().next().map(char::len_utf8).unwrap_or(1);
        out.push_str(&text[index..index + ch_len]);
        index += ch_len;
    }
    out
}

/// Known credential shapes, wherever they appear, even under a name that
/// says nothing (`FOO=sk-...`, a pasted token in a question).
fn redact_known_tokens(text: &str) -> String {
    const PREFIXES: &[&str] = &[
        "github_pat_",
        "sk-ant-",
        "sk-proj-",
        "sk_live_",
        "sk_test_",
        "rk_live_",
        "sk-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
        "glpat-",
        "npm_",
        "pypi-",
    ];
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let found = PREFIXES
            .iter()
            .filter_map(|prefix| rest.find(prefix).map(|at| (at, prefix.len())))
            .chain(rest.find("AKIA").map(|at| (at, 4)))
            .chain(rest.find("AIza").map(|at| (at, 4)))
            .chain(rest.find("eyJ").map(|at| (at, 3)))
            .min_by_key(|(at, _)| *at);
        let Some((at, prefix_len)) = found else {
            out.push_str(rest);
            return out;
        };
        let tail = &rest[at + prefix_len..];
        let tail_len =
            tail.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')).map(char::len_utf8).sum::<usize>();
        // A JWT or a long prefixed token; short lookalikes are ordinary words.
        if tail_len >= 12 {
            out.push_str(&rest[..at]);
            out.push_str(REDACTED_SECRET);
            rest = &rest[at + prefix_len + tail_len..];
        } else {
            out.push_str(&rest[..at + prefix_len]);
            rest = &rest[at + prefix_len..];
        }
    }
}

// Elicitation schemas are provider-owned. Validate the structural constraints at
// the daemon boundary as well as the form, so CLI and concurrent clients agree.
/// A visual's answer against the agent's `answer_schema` (the form subset elicitation supports).
fn validate_answer_value(schema: &Value, value: &Value) -> Result<(), String> {
    validate_form_value(schema, value)
        .map_err(|_| "This answer does not match what the agent asked for. Choose again in the visual.".into())
}

fn validate_form_value(schema: &Value, value: &Value) -> Result<(), String> {
    let invalid = || "Check the form values and required fields before submitting.".to_string();
    let valid_type = match schema.get("type").and_then(Value::as_str) {
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("string") => value.is_string(),
        Some("boolean") => value.is_boolean(),
        Some("number") => value.is_number(),
        Some("integer") => value.as_i64().is_some() || value.as_u64().is_some(),
        _ => true,
    };
    if !valid_type {
        return Err(invalid());
    }
    if let Some(options) = schema.get("enum").and_then(Value::as_array)
        && !options.contains(value)
    {
        return Err(invalid());
    }
    if let Some(options) = schema.get("oneOf").and_then(Value::as_array)
        && !options.iter().any(|option| option.get("const") == Some(value))
    {
        return Err(invalid());
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        for key in schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if value.get(key).is_none() {
                return Err(format!("Provide a value for {key}."));
            }
        }
        for (key, child) in properties {
            if let Some(field) = value.get(key) {
                validate_form_value(child, field)?;
            }
        }
    }
    if let Some(values) = value.as_array() {
        if schema.get("minItems").and_then(Value::as_u64).is_some_and(|n| values.len() < n as usize)
            || schema.get("maxItems").and_then(Value::as_u64).is_some_and(|n| values.len() > n as usize)
        {
            return Err(invalid());
        }
        if let Some(items) = schema.get("items") {
            for item in values {
                validate_form_value(items, item)?;
            }
        }
    }
    if let Some(number) = value.as_f64()
        && (schema.get("minimum").and_then(Value::as_f64).is_some_and(|n| number < n)
            || schema.get("maximum").and_then(Value::as_f64).is_some_and(|n| number > n))
    {
        return Err(invalid());
    }
    if let Some(text) = value.as_str()
        && (schema.get("minLength").and_then(Value::as_u64).is_some_and(|n| text.chars().count() < n as usize)
            || schema.get("maxLength").and_then(Value::as_u64).is_some_and(|n| text.chars().count() > n as usize))
    {
        return Err(invalid());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum ApprovalDecision {
    /// Answer a structured question or form using the provider-native payload.
    Submit {
        response: Value,
    },
    AllowOnce,
    /// Allow and, where the provider supports it, remember for the session.
    AllowAlways,
    Deny {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// A tool invocation as shown in the transcript.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    Completed,
    Interrupted,
    MaxTurns,
    Error,
}

/// A durable, sandboxed HTML reply. Source bytes are stored separately from events.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct HtmlVisual {
    pub id: uuid::Uuid,
    pub title: String,
    /// Agent-requested height cap in CSS pixels.
    pub height: u32,
    /// Content heights measured at publish, ascending by width. Empty when the
    /// preview browser was not installed or measuring exceeded its budget.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub heights: Vec<VisualHeight>,
    /// Set when the agent waits for the reader's answer (`koko_html_publish`
    /// with `await_answer`). The pending question is a [`VISUAL_ANSWER_TOOL`] card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<VisualAsk>,
}

/// A web page a command in the agent's session tried to open (`BROWSER`, `xdg-open`, `open`, … run
/// `koko open-url`). It waits as a row in the thread on every connected client until someone opens
/// it there, dismisses it, or the thread is archived; nothing opens it by itself.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct BrowserOpenRequest {
    pub id: uuid::Uuid,
    /// The page, `http` or `https`, at most 4096 characters.
    pub url: String,
    /// The page's host, for the row's headline.
    pub host: String,
    /// The machine whose agent asked, when it is in a machine network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<crate::MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    /// The program that was asked to open it (`xdg-open`, `open`, `browser`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opener: Option<String>,
    /// Set when the page sends the browser back to a loopback port on the agent's machine (an OAuth
    /// `redirect_uri` on `localhost`): a client on another computer catches it there with
    /// `browser.handoff` before it opens the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback: Option<crate::methods::LoginHandoff>,
}

/// How a page row ended.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BrowserOpenOutcome {
    Opened,
    Dismissed,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct BrowserOpenResolution {
    pub outcome: BrowserOpenOutcome,
    /// The computer it was opened on, as the client named it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_on: Option<String>,
    pub at: DateTime<Utc>,
}

/// An MCP App (SEP-1865) that an MCP tool call opened. Its `ui://` document is
/// snapshotted with the thread (in `html_visuals`, under `id`), so it stays viewable
/// after the agent stops; it is interactive only while the thread's session is live.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct McpApp {
    /// The stored snapshot of the app's document.
    pub id: uuid::Uuid,
    /// The MCP server's name as the harness knows it.
    pub server: String,
    /// The tool's own name on that server (not the harness's prefixed name).
    pub tool: String,
    /// The tool's `_meta.ui.resourceUri` (`ui://…`).
    pub resource_uri: String,
    /// The resource's `_meta.ui.csp`, already filtered to plain origins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub csp: Option<McpAppCsp>,
    /// The resource's `_meta.ui.permissions`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<McpAppPermissions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefers_border: Option<bool>,
}

/// Origins an MCP App declared (`_meta.ui.csp`). An empty list keeps that directive at its default.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct McpAppCsp {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connect_domains: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resource_domains: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frame_domains: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub base_uri_domains: Vec<String>,
}

/// Browser features an MCP App asked for (`_meta.ui.permissions`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct McpAppPermissions {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub camera: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub microphone: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub geolocation: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clipboard_write: bool,
}

/// What a visual asks the reader.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct VisualAsk {
    /// JSON Schema the answer must match, when the agent gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<Value>,
}

/// How a visual's question ended.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VisualAnswerStatus {
    /// The reader sent an answer from the visual.
    Answered,
    /// The reader typed a message instead.
    Replied,
    /// The reader chose Skip.
    Skipped,
    /// The turn ended first.
    Cancelled,
    /// Nobody answered in time.
    TimedOut,
}

/// The receipt under an answered visual.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct VisualAnswerRecord {
    pub status: VisualAnswerStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<Value>,
    /// The words the visual gave the answer ("Layout B · Side panel").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub at: DateTime<Utc>,
}

/// One content height measured at a frame width, in CSS pixels.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
pub struct VisualHeight {
    pub width: u32,
    pub height: u32,
}

/// Why a Coordinator's provider session was replaced (`ContextRotationStarted`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RotationReason {
    /// The session's context passed the rotation budget at the end of a turn.
    Budget,
    /// The session was released for idleness past half the budget.
    Idle,
    /// The user asked for a refresh (`coordinator.refresh_context`).
    Manual,
    /// The Coordinator moved to another harness, model or account.
    HarnessSwitch,
}

impl RotationReason {
    pub fn as_str(self) -> &'static str {
        match self {
            RotationReason::Budget => "budget",
            RotationReason::Idle => "idle",
            RotationReason::Manual => "manual",
            RotationReason::HarnessSwitch => "harness_switch",
        }
    }
}

/// Whether the old session wrote a handoff that passed validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum HandoffStatus {
    Written,
    /// No usable handoff; the fresh session gets the facts and recent messages only.
    Missing {
        why: String,
    },
}

/// Who wrote a harness switch's handoff summary (#218).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HandoffSource {
    /// The previous harness wrote it in a Koko-internal turn before the switch.
    PreviousHarness,
    /// The previous harness was signed out or unavailable: Koko derived the
    /// summary from the transcript, and the record says so.
    Transcript,
}

/// One repository's HEAD when a rotation happened.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RepoHead {
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub sha: String,
}

/// Counts of what the daemon carried into a fresh Coordinator session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RotationCarried {
    pub children: u32,
    pub pull_requests: u32,
    pub tasks: u32,
    pub commits: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub head: Vec<RepoHead>,
}

/// The harness and model on one side of a rotation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HarnessRef {
    pub kind: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Rendered transcript entries, projected from events by the daemon.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "role", rename_all = "snake_case")]
pub enum TranscriptEntry {
    /// A page a command asked to open (`BrowserOpenRequested`), with how it ended.
    BrowserOpen {
        turn_id: TurnId,
        seq: EventSeq,
        at: DateTime<Utc>,
        request: BrowserOpenRequest,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolution: Option<BrowserOpenResolution>,
    },
    Visual {
        turn_id: TurnId,
        seq: EventSeq,
        at: DateTime<Utc>,
        visual: HtmlVisual,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answer: Option<VisualAnswerRecord>,
    },
    Image {
        id: String,
        turn_id: TurnId,
        seq: EventSeq,
        at: DateTime<Utc>,
        origin: EventOrigin,
        source: String,
        /// Set when the image is stored outside the event log; `source` is then empty.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media: Option<MediaRef>,
    },
    User {
        id: MessageId,
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        message: UserMessage,
        at: DateTime<Utc>,
        /// The interaction mode this turn ran in (#111); absent means
        /// `default`, including turns recorded before modes existed.
        #[serde(default, skip_serializing_if = "InteractionMode::is_default")]
        interaction_mode: InteractionMode,
        /// Structured Pal mentions carried by this user message.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pal_mentions: Vec<crate::ThreadPalMention>,
    },
    Assistant {
        id: MessageId,
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        #[serde(default)]
        origin: EventOrigin,
        /// Segment index within one `message_id`. A provider can keep a single
        /// message id across a tool call (Claude streams preamble → tool →
        /// answer under one id); the projection splits the text at each
        /// row-making event so post-tool prose is its own entry, ordered after
        /// the tool. `0` is the first/only segment. `(id, segment)` is the
        /// stable identity a client keys on.
        #[serde(default)]
        segment: u32,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thinking: Option<String>,
        /// The provider closed this segment's reasoning before the message
        /// completed. Only meaningful while `complete` is false.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        thinking_complete: bool,
        at: DateTime<Utc>,
        complete: bool,
    },
    ToolCall {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        #[serde(default)]
        origin: EventOrigin,
        call: ToolCall,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<Value>,
        /// Settled result exists in the event log but was not inlined here.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        output_omitted: bool,
        /// Settled output-delta stream exists in the event log but was not
        /// inlined here. Fetch it through `threads.tool_output`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream_omitted: bool,
        is_error: bool,
        /// The call never returned a result (see the completion event), so
        /// whether it ran is unknown. Clients label the row result unknown
        /// instead of failed.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        result_unknown: bool,
        complete: bool,
        at: DateTime<Utc>,
        /// The MCP App this call opened (`McpAppAttached`). Older clients show the plain result.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mcp_app: Option<McpApp>,
    },
    Approval {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        approval: ApprovalRequest,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        /// Allowed by Full access without asking the user.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        auto: bool,
        /// The delegating agent that answered for the user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answered_by: Option<crate::RequestAnswerer>,
    },
    TurnSummary {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        stop_reason: StopReason,
        usage: Usage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        duration_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        terminal_message_id: Option<MessageId>,
        at: DateTime<Utc>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        /// The classified cause of `error`, when Koko could tell (from `TurnFailed::problem`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        problem: Option<crate::rpc::Problem>,
        /// The figures are what a failed attempt reported before it ended,
        /// so they may be incomplete. Absent on completed turns and on
        /// summaries from before failed turns carried usage.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        partial: bool,
    },
    /// Stable launch row for a provider-owned task. Later snapshots update the
    /// task in place; `seq` remains the first event that made it visible.
    RuntimeTask {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        task: RuntimeTask,
        at: DateTime<Utc>,
    },
    Notice {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        level: NoticeLevel,
        text: String,
        at: DateTime<Utc>,
        /// What the provider notice carried (a fork notice names its machine and thread). Absent for plain notices.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        /// The classified cause of an error notice (from `ProviderNotice::problem`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        problem: Option<crate::rpc::Problem>,
    },
    Reverted {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        commit: String,
        /// False for a conversation-only rewind (files kept). Entries from
        /// before the choice existed always restored files.
        #[serde(default = "default_true")]
        files_restored: bool,
        #[serde(default)]
        conversation: RewindConversation,
        /// Turns this rewind removed; see the rewind event. Absent on
        /// entries projected from rewinds recorded before the ids were kept.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        removed_turn_ids: Vec<TurnId>,
        at: DateTime<Utc>,
    },
    /// This thread forked from another thread after `source_turn_id`: the
    /// history above is copied, everything below is the fork's own.
    Forked {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        source_thread_id: ThreadId,
        source_turn_id: TurnId,
        source_title: String,
        conversation: ForkConversation,
        environment: ForkEnvironment,
        at: DateTime<Utc>,
    },
    /// Deselected repositories of a group worktree thread changed outside its
    /// worktree during this turn. Koko never reverts them; clients show a quiet warning.
    OutsideRepoChanged {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        repos: Vec<OutsideRepoChange>,
        at: DateTime<Utc>,
    },
    /// This turn's tool records show edits outside the thread's folder; the
    /// turn diff cannot show them, so clients note it under the turn.
    OutsideEditsDetected {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        edits: OutsideEdits,
        at: DateTime<Utc>,
    },
    /// A pull request this turn created or pushed to; clients draw a live card under the turn.
    PullRequestLinked {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        link: PullRequestLink,
        at: DateTime<Utc>,
    },
    /// A Coordinator context refresh. `pending` while the old session is still
    /// writing its handoff; then the outcome, with the handoff the user may edit.
    Rotation {
        /// The turn the refresh followed (nil before the first turn).
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        rotation_id: String,
        reason: RotationReason,
        pending: bool,
        used_tokens: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_status: Option<HandoffStatus>,
        /// The user edited the handoff after the refresh.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        edited: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        carried: Option<RotationCarried>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<HarnessRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<HarnessRef>,
        at: DateTime<Utc>,
    },
    /// `/clear`: a fresh provider session began here. Shown as a "New session" divider after the turn it followed.
    SessionCleared {
        /// The turn the clear followed.
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        at: DateTime<Utc>,
    },
    /// The model or effort changed before the next turn (`TurnSettingsChanged`), shown after the turn it followed.
    SettingsChanged {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        provider: ProviderInstance,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_effort: Option<String>,
        at: DateTime<Utc>,
    },
    /// The permission mode or branch changed before the next turn (`TurnContextChanged`), shown after the turn it
    /// followed. Each pair is present only when that part changed.
    ContextChanged {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<PermissionMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_permission_mode: Option<PermissionMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_branch: Option<String>,
        at: DateTime<Utc>,
    },
    /// A held send waited for its agent to update and the update finished (`SendAgentUpdateWaitEnded`, succeeded):
    /// shown as a line after the turn it followed, so a change in the agent's behaviour has a visible cause.
    AgentUpdated {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        provider: ProviderKind,
        at: DateTime<Utc>,
    },

    /// What a thread moved here with "Continue on…" said and did on its first machine.
    History {
        turn_id: TurnId,
        #[serde(default)]
        seq: EventSeq,
        from_machine: crate::MachineId,
        from_machine_name: String,
        from_thread: ThreadId,
        from_title: String,
        items: Vec<crate::HistoryItem>,
        #[serde(default, skip_serializing_if = "is_zero_u32")]
        omitted: u32,
        at: DateTime<Utc>,
    },
    /// Inline consultation reply from a Pal tagged in a regular thread.
    PalConsultation {
        id: uuid::Uuid,
        source_message_id: MessageId,
        turn_id: TurnId,
        at: DateTime<Utc>,
        seq: EventSeq,
        pal_id: crate::PalId,
        pal_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pal_avatar: Option<crate::PalAvatar>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pal_hue: Option<u16>,
        lane_thread_id: ThreadId,
        text: String,
        status: crate::PalConsultationStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        tools: Vec<crate::PalConsultationToolActivity>,
    },
}

fn is_zero_u32(value: &u32) -> bool {
    *value == 0
}

/// Per-provider configuration in settings.json.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProviderSettings {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub accounts: std::collections::BTreeMap<String, ProviderAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_account: Option<String>,
    /// Account overrides keyed by the registered project path.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub project_accounts: std::collections::BTreeMap<String, String>,
    /// Absolute path to the executable; omit to look it up on PATH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<String>,
    /// Default model for new threads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Extra environment variables for the provider process.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub env: std::collections::BTreeMap<String, String>,
    /// OMP profiles keyed by the registered project's absolute path. Worktrees
    /// inherit their project's profile; an empty value selects OMP's default.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub project_profiles: std::collections::BTreeMap<String, String>,
    /// "Compact idle threads" for one account, keyed by its instance
    /// (`default` is the harness's own sign-in). Absent: the global choice.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub idle_compaction: std::collections::BTreeMap<String, IdleCompaction>,
    /// Opt in to lending this provider's sign-ins to other machines in the network (`K-05`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_lending: bool,
    /// The user's declaration of image support per model selector (or the
    /// concrete id it resolves to), overriding what the harness reports.
    /// Absent means trust the harness; unknown capability never blocks.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub model_image_input: std::collections::BTreeMap<String, bool>,
    /// The user's declaration of audio support per model selector (or the
    /// concrete id it resolves to), overriding what the harness reports.
    /// Absent means trust the harness; unknown capability falls back to a
    /// file reference rather than blocking.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub model_audio_input: std::collections::BTreeMap<String, bool>,
}

/// User settings persisted at `<data_dir>/settings.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Settings {
    pub default_provider: ProviderKind,
    /// Providers unavailable for new work on this machine. Existing threads are kept.
    pub disabled_providers: std::collections::BTreeSet<ProviderKind>,
    pub default_permission_mode: PermissionMode,
    /// Global default for new threads; projects can override.
    pub worktrees_default: bool,
    /// Fetch a new worktree's base branch first (briefly, never blocking or
    /// failing creation) and start from the newest remote commit when the
    /// local base is only behind it. On by default; off starts worktrees
    /// from the local branch as it stands.
    #[serde(default = "default_true")]
    pub fetch_base_branch: bool,
    /// Remove clean, merged, inactive managed worktrees when their thread is archived.
    pub automatic_worktree_cleanup: bool,
    /// Generate thread titles with a model after the first turn.
    pub generate_titles: bool,
    /// Provider used for titles; falls back to the thread's own provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_provider: Option<ProviderKind>,
    pub providers: std::collections::BTreeMap<ProviderKind, ProviderSettings>,
    /// Show OS notifications when a turn ends or needs approval.
    pub notifications: bool,
    /// With `notifications` on, skip plain finished turns and keep only
    /// approvals, questions, and failures. Off by default.
    pub notifications_needs_you_only: bool,
    /// Show OS notifications when a terminal command finishes or fails, or
    /// a terminal's program exits (#115). Independent of `notifications`.
    pub terminal_notifications: bool,
    /// Check installed harnesses daily and update them when idle. Opt-in per environment.
    pub auto_update_harnesses: bool,
    /// Ask each harness's release feed once a day whether a newer version is out. Sends only the
    /// package or feed request, nothing about the user. On by default.
    pub check_harness_versions: bool,
    /// Check the release feed daily and replace this daemon when idle. Opt-in
    /// per environment; ignored for a daemon the desktop app manages.
    pub auto_update_daemon: bool,
    /// Which releases the desktop app and a self-updating daemon move to.
    pub update_track: UpdateTrack,
    /// How the daemon trims CPU and memory while nothing needs it.
    pub background: BackgroundSettings,
    /// Which networks other devices can reach this daemon on.
    pub access: AccessSettings,
    /// Desktop control through CuaDriver for non-Codex harnesses.
    pub computer_use: ComputerUseSettings,
    /// Web pages agents open in Koko's own browser. Per machine.
    pub browser_use: BrowserUseSettings,
    /// An experiment: what agents learn in a project, shared with every agent there. Per machine.
    pub project_memory: ProjectMemorySettings,
    /// Antigravity's link to Koko's tools. Per machine: it is one entry in this machine's `agy` MCP servers.
    pub antigravity: AntigravitySettings,
    /// Limits on agents delegating work to other agents.
    pub orchestration: OrchestrationSettings,
    /// MCP servers the Coordinator may use, by harness. Local to this machine; off by default.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub coordinator_mcp_servers: BTreeMap<ProviderKind, Vec<String>>,
    /// Give new agent sessions a short guide to Koko: images, notes and
    /// tasks, other threads, helpers. Applies to sessions started after the change.
    pub tell_agents_about_koko: bool,
    /// Whether an agent's question may carry a default and a wait, and the
    /// longest wait it can set (`koko_ask_user`).
    pub ask_deadlines: AskDeadlineSettings,
    /// Folders outside a project the user allowed the Preview panel to serve
    /// files from, and chat links to open read-only (`threads.files.outside`).
    /// Canonical absolute paths; a grant covers descendants.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_allowed_folders: Vec<String>,
    /// Joining and staying joined to the machine network.
    pub network: NetworkSettings,
    /// When long threads are compacted.
    pub compaction: CompactionSettings,
    /// How long a thread goes without a turn before it auto-settles.
    pub older_after: OlderAfter,
    /// How long a settled thread stays settled before it archives on its own. Off by default:
    /// settling alone never archives. A thread an enabled schedule keeps never archives this way,
    /// since archiving makes its scheduled runs fail.
    #[serde(default)]
    pub archive_settled_after: ArchiveSettledAfter,
    /// How long an ACP agent may go without turn progress before Koko fails the turn as
    /// stopped responding. Applies to turns started after the change.
    #[serde(default)]
    pub acp_idle_limit: AcpIdleLimit,
    /// Accounts across machines: the same on every machine of the network, kept in step by the
    /// daemons themselves (`peer.accounts.sync`). Each daemon maps a key to its own login by email.
    #[serde(default, skip_serializing_if = "AccountsShared::is_empty")]
    pub accounts_shared: AccountsShared,
    /// What happens when a thread settles, by project id. A project that is absent keeps everything off.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thread_cleanup: BTreeMap<String, ThreadCleanupSettings>,
    /// Usage pricing: per-model prices and model mappings for cost totals.
    #[serde(default, skip_serializing_if = "UsageSettings::is_empty")]
    pub usage: UsageSettings,
    /// How generated commit messages and pull request text are written.
    pub source_control: SourceControlSettings,
}

/// The writing style for generated commit messages and pull request text.
/// Wording only: the generation format (subject length, `TITLE:`/`BODY:`
/// shape) always applies, and text the user typed is never rewritten. The
/// writing model choice (`title_provider` and the thread's own provider)
/// stays independent of this setting.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SourceControlSettings {
    pub writing_style: WritingStyle,
    /// The user's own style instructions, used when `writing_style` is
    /// `Custom`. Kept across style switches; only the first
    /// [`CUSTOM_WRITING_STYLE_MAX_CHARS`] characters reach a generation
    /// prompt.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub custom_writing_style: String,
}

/// How much of the custom writing style a generation prompt carries.
pub const CUSTOM_WRITING_STYLE_MAX_CHARS: usize = 2000;

/// Which voice generated source-control text follows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WritingStyle {
    /// Match the repository's own conventions, inferred from its recent
    /// commit subjects and pull request titles. Empty history (or no
    /// GitHub CLI) falls back to concise writing.
    #[default]
    Repository,
    /// Conventional Commits (`feat(scope): description`).
    Conventional,
    /// The user's custom instructions.
    Custom,
}

/// Per-model prices and model mappings for usage cost totals. Prices are
/// API-equivalent estimates: they price recorded tokens, they are not a bill.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct UsageSettings {
    /// Providers excluded from usage tracking.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub untracked_providers: std::collections::BTreeSet<ProviderKind>,
    /// Custom prices by model id, USD per million tokens.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_prices: Vec<ModelPrice>,
    /// Alias or preview model ids counted toward a target model's totals.
    /// Applied before totals; removing a mapping reverses it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_mappings: Vec<ModelMapping>,
}

impl UsageSettings {
    pub fn is_empty(&self) -> bool {
        self.untracked_providers.is_empty() && self.model_prices.is_empty() && self.model_mappings.is_empty()
    }

    /// The model whose totals `model` counts toward, following mappings
    /// (a mapping chain resolves to its end; a cycle stops at the repeat).
    pub fn mapped_model<'a>(&'a self, model: &'a str) -> &'a str {
        let mut current = model;
        for _ in 0..self.model_mappings.len() {
            match self.model_mappings.iter().find(|mapping| mapping.from == current) {
                Some(mapping) if mapping.to != current => current = &mapping.to,
                _ => break,
            }
        }
        current
    }

    pub fn price_for(&self, model: &str) -> Option<&ModelPrice> {
        self.model_prices.iter().find(|price| price.model == model)
    }
}

/// A custom price for one model, USD per million tokens.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ModelPrice {
    pub model: String,
    pub input_per_million: f64,
    pub output_per_million: f64,
    /// Cache-read price. Absent: cache reads price at the input price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_per_million: Option<f64>,
    /// Cache-write price. Absent: cache writes price at the input price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_per_million: Option<f64>,
    /// One-hour cache-write price. Absent: one-hour writes price at the
    /// cache-write price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_1h_per_million: Option<f64>,
}

impl ModelPrice {
    /// The API-equivalent cost of these tokens at this price.
    pub fn cost(&self, usage: &Usage) -> f64 {
        let per_million = |tokens: u64, price: f64| tokens as f64 * price / 1_000_000.0;
        per_million(usage.input_tokens, self.input_per_million)
            + per_million(usage.output_tokens, self.output_per_million)
            + per_million(usage.cache_read_tokens, self.cache_read_per_million.unwrap_or(self.input_per_million))
            + per_million(
                usage.cache_write_tokens.saturating_sub(usage.cache_write_1h_tokens.min(usage.cache_write_tokens)),
                self.cache_write_per_million.unwrap_or(self.input_per_million),
            )
            + per_million(
                usage.cache_write_1h_tokens.min(usage.cache_write_tokens),
                self.cache_write_1h_per_million.unwrap_or_else(|| self.cache_write_per_million.unwrap_or(self.input_per_million)),
            )
    }

    /// What cache reads saved against the full input price. Absent when
    /// no cache-read price is set or nothing was read from cache.
    pub fn cache_saved(&self, usage: &Usage) -> Option<f64> {
        let read = self.cache_read_per_million?;
        let saved = usage.cache_read_tokens as f64 * (self.input_per_million - read) / 1_000_000.0;
        (usage.cache_read_tokens > 0 && saved > 0.0).then_some(saved)
    }
}

/// Count one model id's usage toward another model's totals.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelMapping {
    pub from: String,
    pub to: String,
}

/// When an idle thread counts as settled. An archived thread is always settled; a thread whose turn just ended is
/// not, since agents often leave a dev server running on purpose.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SettleAfter {
    /// Only archiving settles a thread.
    #[default]
    Never,
    ThirtyMinutes,
    TwoHours,
    OneDay,
}

impl SettleAfter {
    /// How long a thread goes without a turn before it settles, or `None` when only archiving settles it.
    pub fn duration(self) -> Option<chrono::Duration> {
        match self {
            Self::Never => None,
            Self::ThirtyMinutes => Some(chrono::Duration::minutes(30)),
            Self::TwoHours => Some(chrono::Duration::hours(2)),
            Self::OneDay => Some(chrono::Duration::days(1)),
        }
    }
}

/// The build output folders "Clean build output" removes when a project names none.
pub const DEFAULT_BUILD_OUTPUT_FOLDERS: [&str; 11] =
    ["target", "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", "dist", "build", "DerivedData", ".build"];

/// A project's cleanup when its threads settle. Everything is off by default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ThreadCleanupSettings {
    /// This project's auto-settle time, overriding the global `older_after`. Absent: inherit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_after: Option<OlderAfter>,
    /// When an idle thread settles.
    pub settle_after: SettleAfter,
    /// Stop the processes and ports a thread started once it settles.
    pub stop_on_settle: bool,
    /// Remove the build output of a thread's worktree once it settles. Only folders git ignores are removed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clean_on_settle: bool,
    /// Remove the build output of a thread's worktree when the thread is archived.
    pub clean_on_archive: bool,
    /// Folder names "Clean build output" removes. Empty: [`DEFAULT_BUILD_OUTPUT_FOLDERS`]. Only folders git ignores
    /// are ever removed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub build_output_folders: Vec<String>,
}

impl ThreadCleanupSettings {
    /// The folder names cleaning looks for: the project's own list, else the default one.
    pub fn folders(&self) -> Vec<String> {
        if self.build_output_folders.is_empty() {
            DEFAULT_BUILD_OUTPUT_FOLDERS.iter().map(|name| name.to_string()).collect()
        } else {
            self.build_output_folders.clone()
        }
    }
}

impl Settings {
    /// The cleanup settings of one project; all off when it has none.
    pub fn cleanup_for(&self, project_id: &str) -> ThreadCleanupSettings {
        self.thread_cleanup.get(project_id).cloned().unwrap_or_default()
    }

    /// The auto-settle time for one project: its own choice when it has one, else the global setting.
    pub fn older_after_for(&self, project_id: &str) -> OlderAfter {
        self.thread_cleanup.get(project_id).and_then(|cleanup| cleanup.older_after).unwrap_or(self.older_after)
    }
}

/// What every machine agrees on about the provider accounts. A key is `<kind>:<email>`, lowercase
/// (`claude-code:me@example.com`); storage stays per machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct AccountsShared {
    /// Name, colour and "Only when I choose" of each account, by key.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub profiles: BTreeMap<String, AccountProfile>,
    /// The one default account of each harness, for every machine.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub defaults: BTreeMap<ProviderKind, String>,
    /// Per-project choices by repository identity (`RepoIdentity::key`), then harness.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub projects: BTreeMap<String, BTreeMap<ProviderKind, String>>,
    /// Offers the user put off or turned down, by offer id (`accounts.offers`).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub offers: BTreeMap<String, OfferDismissal>,
}

impl AccountsShared {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }

    /// The key an account has across machines: `<kind>:<email>`, lowercase.
    pub fn key(kind: ProviderKind, email: &str) -> String {
        format!("{}:{}", kind.as_str(), email.trim().to_lowercase())
    }

    /// Whether the account with this email is marked "Only when I choose".
    pub fn manual_only(&self, kind: ProviderKind, email: Option<&str>) -> bool {
        email.is_some_and(|email| self.profiles.get(&Self::key(kind, email)).is_some_and(|profile| profile.manual_only))
    }
}

/// How an account looks and is used, the same on every machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AccountProfile {
    pub name: String,
    /// Palette key, as `ProviderAccount::color`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// "Only when I choose": never picked for a new thread or an automatic switch.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub manual_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OfferDismissalState {
    /// "Not now": hidden until the offer's fingerprint changes.
    Later,
    /// "Never": hidden for good.
    Never,
}

/// An offer the user dismissed, with the fingerprint of the situation it was dismissed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct OfferDismissal {
    pub state: OfferDismissalState,
    pub fingerprint: String,
}

/// Auto-settle: how long a top-level thread goes without a turn before the daemon settles it.
/// Settling never archives a thread or touches its worktree.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OlderAfter {
    Never,
    ThirtyMinutes,
    TwoHours,
    OneDay,
    ThreeDays,
    #[default]
    SevenDays,
    ThirtyDays,
}

impl OlderAfter {
    /// The inactivity after which a thread moves, or `None` when threads never move.
    pub fn duration(self) -> Option<chrono::Duration> {
        match self {
            Self::Never => None,
            Self::ThirtyMinutes => Some(chrono::Duration::minutes(30)),
            Self::TwoHours => Some(chrono::Duration::hours(2)),
            Self::OneDay => Some(chrono::Duration::days(1)),
            Self::ThreeDays => Some(chrono::Duration::days(3)),
            Self::SevenDays => Some(chrono::Duration::days(7)),
            Self::ThirtyDays => Some(chrono::Duration::days(30)),
        }
    }
}

/// Archive a settled thread once it has stayed settled this long, counted from when it settled
/// (`Thread.older_at`), by hand or on its own. The optional third stage after Settled: off unless
/// the person picks a time, and archived threads follow the usual archive rules.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveSettledAfter {
    #[default]
    Never,
    SevenDays,
    ThirtyDays,
    NinetyDays,
}

impl ArchiveSettledAfter {
    /// How long a thread stays settled before it archives, or `None` when settled threads stay put.
    pub fn duration(self) -> Option<chrono::Duration> {
        match self {
            Self::Never => None,
            Self::SevenDays => Some(chrono::Duration::days(7)),
            Self::ThirtyDays => Some(chrono::Duration::days(30)),
            Self::NinetyDays => Some(chrono::Duration::days(90)),
        }
    }
}

/// The idle-progress watchdog for ACP turns: an agent that stays alive but makes no turn
/// progress (content, tool calls, plan updates) for this long has its turn failed as
/// stopped responding, instead of showing "Working" forever. Waiting on the user or on a
/// running tool, and host sleep, never count. `ProviderDefault` keeps each ACP flavor's
/// own generous bound; a fixed choice replaces it for every flavor; `Off` removes the
/// backstop, so a wedged agent can hold its turn (and the messages queued behind it)
/// until the user interrupts it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcpIdleLimit {
    #[default]
    ProviderDefault,
    FiveMinutes,
    TenMinutes,
    FifteenMinutes,
    TwentyMinutes,
    ThirtyMinutes,
    SixtyMinutes,
    TwoHours,
    Off,
}

impl AcpIdleLimit {
    /// The bound for one ACP flavor: its own default, the fixed choice, or no watchdog.
    pub fn resolve(self, provider_default: Option<std::time::Duration>) -> Option<std::time::Duration> {
        let minutes = match self {
            Self::ProviderDefault => return provider_default,
            Self::Off => return None,
            Self::FiveMinutes => 5,
            Self::TenMinutes => 10,
            Self::FifteenMinutes => 15,
            Self::TwentyMinutes => 20,
            Self::ThirtyMinutes => 30,
            Self::SixtyMinutes => 60,
            Self::TwoHours => 120,
        };
        Some(std::time::Duration::from_secs(minutes * 60))
    }
}

/// When Koko compacts a long thread that sits idle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum IdleCompaction {
    /// Leave it to the harness: Claude Code offers to compact when you come back.
    #[default]
    WhenYouReturn,
    /// Send a compaction about two minutes before the prompt cache expires, while
    /// the history is still cached, on threads above 200 000 tokens.
    BeforeCacheExpires,
    /// Never compact an idle thread, and answer Claude Code's offer with "Don't ask again".
    Never,
}

/// Compaction settings for every harness. Each value is mapped to the harness's
/// own setting at launch; a harness without one ignores it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct CompactionSettings {
    /// What happens to a long thread left idle. Accounts can override it.
    pub idle: IdleCompaction,
    /// Context size at which each harness compacts on its own
    /// (100 000..=1 000 000 tokens). A harness absent here keeps its default.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub auto_compact_tokens: BTreeMap<ProviderKind, u64>,
    /// Labs, "Compact in the background" (issue #386), per harness: off unless the
    /// harness is listed. While a turn runs, Koko prepares a compacted copy of the
    /// thread's session and switches to it at the next message. Only harnesses in
    /// [`BACKGROUND_COMPACTION_HARNESSES`] take part; others keep today's behavior.
    #[serde(skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub background: std::collections::BTreeSet<ProviderKind>,
    /// When the background copy is prepared, as a percentage of the known limit (the
    /// auto-compact threshold, else the context window), 50..=95. Absent: 75.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_start_percent: Option<u8>,
}

/// Harnesses with a safe native path for background compaction: each forks a saved
/// session at a turn boundary into a new session and leaves the source untouched.
/// Claude Code keeps everything through the last finished turn (`--fork-session`
/// with `--resume-session-at`); Codex (`thread/fork`), OpenCode (`fork`), Pi (`fork`)
/// and OMP (`branch`) cut before it, and that turn rides along as text. Cursor,
/// Antigravity, Grok Build and ACP agents cannot fork a saved session.
pub const BACKGROUND_COMPACTION_HARNESSES: [ProviderKind; 5] =
    [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp];
/// Where the background copy starts when no percentage is set.
pub const DEFAULT_BACKGROUND_START_PERCENT: u8 = 75;
/// The range of percentages Koko accepts.
pub const BACKGROUND_START_PERCENT_RANGE: std::ops::RangeInclusive<u8> = 50..=95;

/// Why a background compaction copy was thrown away (`BackgroundCompactionDiscarded`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundCompactionDiscard {
    /// The harness compacted the thread itself after the copy was made.
    Stale,
    /// The thread left the copied session (another account, harness or session).
    SessionChanged,
    /// The conversation was rewound or a message edited after the copy was made.
    Reverted,
    /// `/clear` started a fresh session.
    Cleared,
    /// A later exchange carried an image or file the copy cannot be given as text.
    Attachment,
    /// Too much happened after the copy was made to carry it over as text.
    TailTooLarge,
    /// The copy did not come back compacted, or not smaller.
    ValidationFailed,
    /// The copy could not be prepared (the harness failed, timed out or tried to do work).
    Failed,
    /// The setting was turned off for this harness.
    SettingOff,
    /// The person asked for `/compact` themselves.
    Superseded,
    /// The daemon stopped before the copy was used.
    Shutdown,
}

impl BackgroundCompactionDiscard {
    /// Why, in a few words, for the transcript's notice ("Background compaction not used: …").
    pub fn label(self) -> &'static str {
        match self {
            Self::Stale => "the agent compacted on its own",
            Self::SessionChanged => "the chat moved to another session",
            Self::Reverted => "the conversation was rewound",
            Self::Cleared => "a new session started",
            Self::Attachment => "a later message had an attachment",
            Self::TailTooLarge => "too much happened since it was prepared",
            Self::ValidationFailed => "the compacted copy did not check out",
            Self::Failed => "the agent could not prepare it",
            Self::SettingOff => "the setting was turned off",
            Self::Superseded => "you asked to compact",
            Self::Shutdown => "Koko stopped before it was used",
        }
    }
}

/// 312 000 → "312K", 1 000 000 → "1M", 750 → "750" (the client's `tokenSize`).
pub fn token_size(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let tenths = (tokens + 50_000) / 100_000;
        return if tenths.is_multiple_of(10) { format!("{}M", tenths / 10) } else { format!("{}.{}M", tenths / 10, tenths % 10) };
    }
    if tokens >= 1000 {
        return format!("{}K", (tokens + 500) / 1000);
    }
    tokens.to_string()
}

/// The transcript's line for `BackgroundCompactionSwitched`.
/// `after` is `None` for a harness that reports no size until its next reply.
pub fn background_compaction_text(before: u64, after: Option<u64>) -> String {
    match after {
        Some(after) => format!("Compacted in the background: {} → {} tokens", token_size(before), token_size(after)),
        None => format!("Compacted in the background from {} tokens", token_size(before)),
    }
}

/// The transcript's line for `BackgroundCompactionDiscarded`.
pub fn background_compaction_discarded_text(reason: BackgroundCompactionDiscard) -> String {
    format!("Background compaction not used: {}", reason.label())
}

/// The smallest auto-compact threshold Koko accepts.
pub const MIN_AUTO_COMPACT_TOKENS: u64 = 100_000;
/// The largest auto-compact threshold Koko accepts.
pub const MAX_AUTO_COMPACT_TOKENS: u64 = 1_000_000;

impl CompactionSettings {
    /// Why the settings cannot be saved, if they cannot.
    pub fn validate(&self) -> Result<(), String> {
        if self.auto_compact_tokens.values().any(|tokens| !(MIN_AUTO_COMPACT_TOKENS..=MAX_AUTO_COMPACT_TOKENS).contains(tokens)) {
            return Err("Set the auto-compact threshold between 100 000 and 1 000 000 tokens, or choose Default.".into());
        }
        if self.background_start_percent.is_some_and(|percent| !BACKGROUND_START_PERCENT_RANGE.contains(&percent)) {
            return Err("Start background compaction between 50% and 95% of the limit.".into());
        }
        Ok(())
    }

    /// Whether "Compact in the background" is on for this harness (and the harness can take part).
    pub fn background_for(&self, kind: ProviderKind) -> bool {
        BACKGROUND_COMPACTION_HARNESSES.contains(&kind) && self.background.contains(&kind)
    }

    /// The share of the limit at which the background copy is prepared, in percent.
    pub fn background_start_percent(&self) -> u8 {
        self.background_start_percent.unwrap_or(DEFAULT_BACKGROUND_START_PERCENT)
    }
}

impl Settings {
    /// "Compact idle threads" for an account: its own choice, else the global one.
    pub fn idle_compaction_for(&self, provider: &ProviderInstance) -> IdleCompaction {
        self.providers
            .get(&provider.kind)
            .and_then(|settings| settings.idle_compaction.get(&provider.instance))
            .copied()
            .unwrap_or(self.compaction.idle)
    }
}

/// The release line updates come from. Every release reaches Dev first as a
/// `vX.Y.Z-dev.N` prerelease; Stable gets a version later, once it has shipped
/// on Dev. A machine never moves to an older version: after switching from Dev
/// to Stable it keeps its dev build until a stable release is newer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UpdateTrack {
    #[default]
    Stable,
    Dev,
}

/// Limits for questions that answer themselves after a deadline. Read each
/// time an agent asks. Approvals, passwords, secrets, sign-ins and
/// permissions never have a deadline, whatever these say.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct AskDeadlineSettings {
    /// Let an agent give a question a default and a wait. Off: the question waits for the user.
    pub enabled: bool,
    /// The longest wait an agent can set, in seconds (60..=14400).
    pub max_seconds: u64,
}

impl Default for AskDeadlineSettings {
    fn default() -> Self {
        Self { enabled: true, max_seconds: 15 * 60 }
    }
}

/// Limits for `koko_agent_delegate`. Read each time an agent delegates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct OrchestrationSettings {
    /// Most delegated children one thread may have running at once (1..=16).
    pub max_active_children: u32,
    /// The same limit when the delegating thread is a project's Coordinator (1..=16).
    pub lead_max_children: u32,
    /// Deepest chain of delegation: 1 means only top-level threads delegate (1..=4).
    pub max_depth: u32,
    /// The harness, model and effort a Coordinator uses for a kind of work when
    /// it does not ask for another. Keys: research, implementation, review,
    /// design and test (`general` has no default). Projects override per role.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub role_defaults: BTreeMap<DelegationRole, RoleDefault>,
    /// How freely the Coordinator acts. Projects can override it.
    pub lead_autonomy: LeadAutonomy,
    /// Where the Coordinator's children work when it does not say.
    pub lead_workspace: DelegationWorkspace,
    /// Let the Coordinator push and open pull requests without asking first.
    /// Merging a pull request always asks.
    pub lead_push_without_asking: bool,
    /// Start a fresh Coordinator session, with a handoff, once its context passes
    /// this many tokens (at most half the model's window). 0 turns it off;
    /// otherwise at least 50 000. Projects can override it.
    pub rotation_budget_tokens: u64,
}

/// The built-in Coordinator context budget.
pub const DEFAULT_ROTATION_BUDGET_TOKENS: u64 = 200_000;
/// The smallest budget other than 0 (off).
pub const MIN_ROTATION_BUDGET_TOKENS: u64 = 50_000;

/// Why a context budget cannot be saved, if it cannot.
pub fn validate_rotation_budget(tokens: u64) -> Result<(), String> {
    if tokens != 0 && tokens < MIN_ROTATION_BUDGET_TOKENS {
        return Err("The Coordinator context budget must be 0 (off) or at least 50 000 tokens. Change the value and save again.".into());
    }
    Ok(())
}

impl Default for OrchestrationSettings {
    fn default() -> Self {
        Self {
            max_active_children: 4,
            lead_max_children: 6,
            max_depth: 2,
            role_defaults: BTreeMap::new(),
            lead_autonomy: LeadAutonomy::default(),
            lead_workspace: DelegationWorkspace::Shared,
            lead_push_without_asking: false,
            rotation_budget_tokens: DEFAULT_ROTATION_BUDGET_TOKENS,
        }
    }
}

/// How freely a Coordinator acts before asking the user.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LeadAutonomy {
    /// Acts on its own judgment and reports.
    Act,
    /// Acts on small work; proposes a plan first for anything large or risky.
    #[default]
    ProposeLarge,
    /// Proposes a plan before every piece of work.
    ProposeFirst,
}

impl LeadAutonomy {
    pub fn as_str(self) -> &'static str {
        match self {
            LeadAutonomy::Act => "act",
            LeadAutonomy::ProposeLarge => "propose_large",
            LeadAutonomy::ProposeFirst => "propose_first",
        }
    }

    /// The label users see.
    pub fn label(self) -> &'static str {
        match self {
            LeadAutonomy::Act => "Act",
            LeadAutonomy::ProposeLarge => "Propose large changes",
            LeadAutonomy::ProposeFirst => "Propose first",
        }
    }
}

/// The harness, model and effort used for one kind of delegated work. Every
/// field is optional: an unset one follows the delegating thread.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RoleDefault {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderInstance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// A project's overrides of the Coordinator settings. Absent fields fall back
/// to [`OrchestrationSettings`]. `role_defaults` replaces the global entry of
/// each role it lists.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorOverrides {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub role_defaults: BTreeMap<DelegationRole, RoleDefault>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_autonomy: Option<LeadAutonomy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_workspace: Option<DelegationWorkspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_push_without_asking: Option<bool>,
    /// Most delegated children the Coordinator may have running (1..=16).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_max_children: Option<u32>,
    /// Context budget for this project's Coordinator (0 is off).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation_budget_tokens: Option<u64>,
}

impl CoordinatorOverrides {
    /// Whether nothing is overridden.
    pub fn is_empty(&self) -> bool {
        self.role_defaults.is_empty()
            && self.lead_autonomy.is_none()
            && self.lead_workspace.is_none()
            && self.lead_push_without_asking.is_none()
            && self.lead_max_children.is_none()
            && self.rotation_budget_tokens.is_none()
    }

    /// Why these overrides cannot be saved, if they cannot.
    pub fn validate(&self) -> Result<(), String> {
        if self.role_defaults.contains_key(&DelegationRole::General) {
            return Err("The general role has no default model. Remove it and save again.".into());
        }
        if self.lead_max_children.is_some_and(|children| !(1..=16).contains(&children)) {
            return Err("Active agents per Coordinator must be between 1 and 16. Change the value and save again.".into());
        }
        if let Some(tokens) = self.rotation_budget_tokens {
            validate_rotation_budget(tokens)?;
        }
        for (role, default) in &self.role_defaults {
            if default.model.as_deref().is_some_and(|model| model.trim().is_empty() || model.len() > 256)
                || default.effort.as_deref().is_some_and(|effort| effort.trim().is_empty() || effort.len() > 128)
            {
                return Err(format!("The {role} default has an empty or oversized model or effort. Fix it and save again."));
            }
        }
        Ok(())
    }
}

/// The Coordinator settings in force for one project: its overrides, then the
/// global values, then the built-in defaults.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EffectiveCoordinatorSettings {
    pub role_defaults: BTreeMap<DelegationRole, RoleDefault>,
    pub lead_autonomy: LeadAutonomy,
    pub lead_workspace: DelegationWorkspace,
    pub lead_push_without_asking: bool,
    pub lead_max_children: u32,
    /// 0 when context refresh is off.
    #[serde(default)]
    pub rotation_budget_tokens: u64,
}

impl OrchestrationSettings {
    /// Resolve the settings for a project: its override, else the global value.
    pub fn effective_for(&self, project: Option<&CoordinatorOverrides>) -> EffectiveCoordinatorSettings {
        let mut role_defaults = self.role_defaults.clone();
        if let Some(project) = project {
            for (role, default) in &project.role_defaults {
                role_defaults.insert(*role, default.clone());
            }
        }
        EffectiveCoordinatorSettings {
            role_defaults,
            lead_autonomy: project.and_then(|p| p.lead_autonomy).unwrap_or(self.lead_autonomy),
            lead_workspace: project.and_then(|p| p.lead_workspace).unwrap_or(self.lead_workspace),
            lead_push_without_asking: project.and_then(|p| p.lead_push_without_asking).unwrap_or(self.lead_push_without_asking),
            lead_max_children: project.and_then(|p| p.lead_max_children).unwrap_or(self.lead_max_children),
            rotation_budget_tokens: project.and_then(|p| p.rotation_budget_tokens).unwrap_or(self.rotation_budget_tokens),
        }
    }

    /// Why these settings cannot be saved, if they cannot.
    pub fn validate_coordinator(&self) -> Result<(), String> {
        validate_rotation_budget(self.rotation_budget_tokens)?;
        CoordinatorOverrides { role_defaults: self.role_defaults.clone(), ..Default::default() }.validate()
    }
}

/// Agents drive apps on this computer through a separately installed
/// program: CuaDriver or agent-desktop on macOS, agent-desktop on Windows and
/// Linux. Codex keeps OpenAI's own computer-use plugin where it has one.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ComputerUseSettings {
    /// Offer the computer tools to new agent sessions.
    pub enabled: bool,
    /// Whether an agent may ask to use the real cursor and focus.
    pub foreground: ComputerForeground,
    /// Draw CuaDriver's agent cursor where agents act. Off by default: the
    /// cursor overlay in CuaDriver 0.28 can hold over a gigabyte of
    /// screen-sized frames.
    pub show_cursor: bool,
    /// Apps (display names) agents may control in the background without
    /// asking. Filled by "Always allow" on the approval card.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub always_allowed_apps: Vec<String>,
    /// The program behind the tools on this machine. Unset means the OS
    /// default: CuaDriver on macOS, agent-desktop on Windows and Linux. A
    /// driver this OS lacks falls back to the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<ComputerDriver>,
}

/// Agents open and use web pages in a private browser Koko runs on this machine, one per chat.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct BrowserUseSettings {
    /// Offer the browser tools to new agent sessions, and keep the browser they need installed.
    pub enabled: bool,
    /// Sites (`example.com`, `*.example.com`, or `localhost` for this machine's own pages) agents may
    /// open without asking. Filled by "Always allow" on the approval card.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub allowed_sites: Vec<String>,
    /// Sites, with their subdomains, no page may open or load from.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blocked_sites: Vec<String>,
}

/// Project memory (`koko-daemon/src/project_memory/`). The memories stay on this machine.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ProjectMemorySettings {
    /// Learn from finished turns, and give new agent sessions what the project already knows.
    pub enabled: bool,
}

/// A program that reads and drives apps for the computer tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ComputerDriver {
    /// trycua's CuaDriver.app (macOS).
    CuaDriver,
    /// vercel-labs' agent-desktop CLI (macOS, Windows, Linux).
    AgentDesktop,
}

/// Antigravity has no per-session MCP configuration, so Koko keeps one entry,
/// `koko`, in `agy`'s own MCP servers (added and removed with `agy mcp`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct AntigravitySettings {
    /// Let Antigravity sessions use Koko's tools through that entry. On by
    /// default: a session adds the entry when it starts, and turning this off
    /// removes it.
    pub koko_tools: bool,
}

impl Default for AntigravitySettings {
    fn default() -> Self {
        Self { koko_tools: true }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ComputerForeground {
    /// Background by default; foreground after the user approves it per app.
    #[default]
    Ask,
    /// Background only.
    Never,
}

/// How paired devices reach this machine over Tailscale.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TailscaleAccessMode {
    /// Automatically proxy through Tailscale Serve over HTTPS (`wss://<magicdns>[:port]/ws`).
    MagicDnsHttps,
    /// Connect directly to the Tailscale listener using the MagicDNS hostname (`ws://<magicdns>:<port>/ws`).
    #[default]
    MagicDnsWs,
    /// Connect directly to the Tailscale listener using the Tailscale IPv4 address (`ws://<ip>:<port>/ws`).
    TailscaleIpWs,
}

/// Extra listeners the daemon opens besides its loopback port. Persisted so
/// a restart keeps the daemon reachable for paired phones.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct AccessSettings {
    /// Also listen on this machine's Tailscale address, so devices on the
    /// same tailnet can pair and connect directly.
    pub tailscale: bool,
    /// Preferred Tailscale pairing/access mode (`magic_dns_https`, `magic_dns_ws`, or `tailscale_ip_ws`).
    pub tailscale_mode: TailscaleAccessMode,
    /// HTTPS port Koko configured in `tailscale serve` when `tailscale_mode` is `magic_dns_https`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_serve_port: Option<u16>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            default_provider: ProviderKind::ClaudeCode,
            disabled_providers: Default::default(),
            default_permission_mode: PermissionMode::Supervised,
            worktrees_default: false,
            fetch_base_branch: true,
            automatic_worktree_cleanup: false,
            generate_titles: true,
            title_provider: None,
            providers: Default::default(),
            notifications: true,
            notifications_needs_you_only: false,
            terminal_notifications: true,
            auto_update_harnesses: false,
            check_harness_versions: true,
            auto_update_daemon: false,
            update_track: UpdateTrack::Stable,
            background: BackgroundSettings::default(),
            access: AccessSettings::default(),
            computer_use: ComputerUseSettings::default(),
            browser_use: BrowserUseSettings::default(),
            project_memory: ProjectMemorySettings::default(),
            antigravity: AntigravitySettings::default(),
            orchestration: OrchestrationSettings::default(),
            coordinator_mcp_servers: BTreeMap::new(),
            tell_agents_about_koko: true,
            ask_deadlines: AskDeadlineSettings::default(),
            preview_allowed_folders: Vec::new(),
            network: NetworkSettings::default(),
            compaction: CompactionSettings::default(),
            older_after: OlderAfter::default(),
            archive_settled_after: ArchiveSettledAfter::default(),
            acp_idle_limit: AcpIdleLimit::default(),
            accounts_shared: AccountsShared::default(),
            thread_cleanup: BTreeMap::new(),
            usage: UsageSettings::default(),
            source_control: SourceControlSettings::default(),
        }
    }
}

/// Limits on what the daemon keeps alive after work finishes. Agent processes
/// are resumed from the provider's own session on the next message, so
/// releasing one loses no conversation. Every value is in minutes; `0` turns
/// that limit off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct BackgroundSettings {
    /// Minutes an idle thread keeps its agent process before the daemon
    /// releases it. Threads that are running, awaiting approval, or have
    /// background work are never released.
    pub session_idle_minutes: u32,
    /// Most idle agent processes kept warm at once. The least recently used
    /// are released first, even before their idle time is up.
    pub max_idle_sessions: u32,
    /// Minutes a shell with no attached client and no foreground job stays
    /// open before the daemon closes it.
    pub terminal_idle_minutes: u32,
    /// Minutes with no clients, agents, terminals, or queued work before the
    /// daemon exits. Only for daemons the desktop app starts on demand: the
    /// CLI and remote clients do not restart a daemon that has exited.
    pub daemon_idle_exit_minutes: u32,
    /// While the host runs on battery, release idle agent processes after
    /// `BATTERY_SESSION_IDLE` instead of `session_idle_minutes` and hold
    /// automatic harness updates until power returns.
    pub save_power_on_battery: bool,
    /// Keep the host awake while any agent turn is running on it, via the OS
    /// power assertion APIs. The hold releases when the last turn settles,
    /// never blocks sleep the user asks for, and never wakes a sleeping
    /// machine. Off by default: it spends battery to protect unattended work.
    pub keep_awake_while_working: bool,
    /// Start the provider session for a new local chat while its first
    /// message is being written, so sending does not pay the full startup
    /// cost. The session is adopted only when the first turn starts exactly
    /// as predicted; it counts against `max_idle_sessions` and expires when
    /// the draft is abandoned.
    pub prewarm_first_turn: bool,
}

impl Default for BackgroundSettings {
    fn default() -> Self {
        Self {
            session_idle_minutes: 10,
            max_idle_sessions: 4,
            terminal_idle_minutes: 60,
            daemon_idle_exit_minutes: 0,
            save_power_on_battery: false,
            keep_awake_while_working: false,
            prewarm_first_turn: true,
        }
    }
}

impl BackgroundSettings {
    fn minutes(value: u32) -> Option<std::time::Duration> {
        (value > 0).then(|| std::time::Duration::from_secs(u64::from(value) * 60))
    }
    /// `None` keeps idle agent processes indefinitely.
    pub fn session_idle(&self) -> Option<std::time::Duration> {
        Self::minutes(self.session_idle_minutes)
    }
    /// `None` keeps every idle agent process.
    pub fn idle_session_cap(&self) -> Option<usize> {
        (self.max_idle_sessions > 0).then_some(self.max_idle_sessions as usize)
    }
    /// `None` keeps detached shells open until they exit or are closed.
    pub fn terminal_idle(&self) -> Option<std::time::Duration> {
        Self::minutes(self.terminal_idle_minutes)
    }
    /// `None` keeps the daemon running until it is stopped.
    pub fn daemon_idle_exit(&self) -> Option<std::time::Duration> {
        Self::minutes(self.daemon_idle_exit_minutes)
    }
    /// Grace an idle agent process gets on battery before it is released:
    /// long enough to answer a follow-up without a resume, short enough to
    /// matter for the battery.
    pub const BATTERY_SESSION_IDLE: std::time::Duration = std::time::Duration::from_secs(60);
}

/// Why the daemon closed an agent process. The thread's conversation is kept
/// by the provider and resumes with the next message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionReleaseReason {
    /// The user released a parked process to reconnect on the next message.
    Manual,
    /// The thread was idle for longer than `background.session_idle_minutes`.
    Idle,
    /// More idle processes were alive than `background.max_idle_sessions`.
    Capacity,
    /// The harness was closed so it could be updated.
    Update,
    /// The host is on battery and `background.save_power_on_battery` is on.
    Power,
}

impl SessionReleaseReason {
    /// Transcript copy for the releases that can surprise. Idle and update
    /// releases are the expected end of a quiet thread and get no row.
    /// Mirrored in `packages/koko-client/src/transcript.ts` for live events.
    pub fn notice_text(self) -> Option<&'static str> {
        match self {
            Self::Manual => Some("Agent released. Your next message resumes the saved conversation."),
            Self::Capacity => Some("Agent process closed to stay under the warm limit. Your next message resumes it."),
            Self::Power => Some("Agent process closed to save battery. Your next message resumes it."),
            Self::Idle | Self::Update => None,
        }
    }
}

/// How a rewind treated the provider conversation, so clients can label the
/// result honestly instead of implying every rewind forks natively.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "kebab-case")]
pub enum RewindConversation {
    /// The provider conversation itself was forked or resumed at the kept
    /// turns; the rewound turns are gone from its history.
    #[default]
    Forked,
    /// The provider cannot drop turns, so the next turn starts a fresh
    /// session seeded with the kept history (a portable handoff).
    FreshSession,
    /// The conversation could not be rewound; the provider still holds the
    /// rewound turns. Kept for events recorded before the fresh-session
    /// fallback existed.
    Unchanged,
}

/// How a fork's provider conversation carried over from its source, so
/// clients can label the boundary honestly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ForkConversation {
    /// The provider session itself forks at the boundary turn on the fork's
    /// first send; later source turns never enter its history.
    Native,
    /// The provider cannot fork its session here, so the fork's first send
    /// starts a fresh session seeded with the retained transcript.
    Reconstructed,
}

/// Where a fork runs, chosen when it is created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ForkEnvironment {
    /// Its own git worktree and branch, starting at the boundary turn's
    /// checkpoint.
    Worktree,
    /// The source thread's current folder: its worktree when it has one,
    /// else the project checkout. Two threads can then write one folder.
    Local,
}

/// The lineage of a thread forked from another thread on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ForkLineage {
    /// The thread this one forked from.
    pub thread_id: ThreadId,
    /// The source turn this thread's copied history ends at.
    pub turn_id: TurnId,
    /// The source thread's title when the fork was made, for the boundary
    /// divider when the source is renamed or gone.
    pub title: String,
    pub conversation: ForkConversation,
    pub environment: ForkEnvironment,
    /// Whether the fork was created as a side chat. Older forks have no marker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat: Option<bool>,
}

/// Git snapshots bracketing one turn. `after` is absent while the turn runs.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Checkpoint {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    /// Commit hash of the working tree before the turn started.
    pub before: String,
    /// Commit hash after the turn ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// Provider-side id of this turn, for conversation rewind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_turn_id: Option<String>,
    /// Provider-side id of the last entry of this turn, for conversation rewind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_turn_end: Option<String>,
    pub created_at: DateTime<Utc>,
    /// Group threads: one entry per included member, in project order. `before`
    /// and `after` above are the primary member's, so older clients keep working.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoCheckpoint>,
    /// A member could not be snapshotted; rewinding to this turn is refused.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
}

/// One member's snapshots for a group thread's turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RepoCheckpoint {
    /// Member path ("." for the group folder).
    pub repo: String,
    pub before: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FileChange {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    /// Group threads: the member this file belongs to. `path` stays relative to the
    /// thread cwd (`api/src/x.rs`), so links and `threads.files.read` work unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// A generated file (a lockfile or a generated-code header): clients list
    /// it after hand-written files and start it collapsed, counts visible.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub generated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Diff {
    pub from: String,
    pub to: String,
    pub files: Vec<FileChange>,
    /// Unified diff text (`git diff --no-color`), empty when nothing changed.
    pub patch: String,
    /// True when an oversized patch was cut to the daemon's transport limit.
    #[serde(default)]
    pub patch_truncated: bool,
    /// Group threads: per-member summary in project order, including included
    /// members with no changes. `from`/`to` above are the primary member's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoDiff>,
    /// Branch source only: the base branch the merge-base was taken against.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// Branch state of the worktree this diff was read from, taken from git at
    /// diff time. Group threads report it per member in `repos` instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<WorktreeHead>,
}

/// The branch state of a worktree, read from git at diff time rather than
/// from Koko's stored thread state, so a checkout made outside Koko shows up
/// instead of being silently assumed away.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeHead {
    /// Branch checked out in the worktree. Absent when HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Commit HEAD points at when detached. Absent on a branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_commit: Option<String>,
    /// Branch Koko recorded for the thread (or group member), when it recorded one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_branch: Option<String>,
    /// The checked-out state is not `expected_branch`: another branch, or detached.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub branch_mismatch: bool,
    /// Plain-language mismatch note, present only on mismatch, so an agent
    /// reading the diff surfaces it instead of acting on a stale assumption.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl WorktreeHead {
    /// Compare against the branch Koko recorded for the thread: fills
    /// `expected_branch`, `branch_mismatch` and the plain-language `note`.
    pub fn expect_branch(&mut self, expected: Option<&str>) {
        self.expected_branch = expected.map(str::to_string);
        self.branch_mismatch = match (expected, &self.branch) {
            (Some(expected), Some(branch)) => branch != expected,
            (Some(_), None) => true,
            _ => false,
        };
        self.note = if !self.branch_mismatch {
            None
        } else if let Some(branch) = &self.branch {
            Some(format!("Worktree is on branch '{branch}', not '{}', the branch recorded for this thread.", expected.unwrap_or_default()))
        } else {
            Some(format!(
                "Worktree HEAD is detached at {}, not on '{}', the branch recorded for this thread.",
                self.detached_commit.as_deref().unwrap_or("an unknown commit"),
                expected.unwrap_or_default()
            ))
        };
    }
}

/// One member's totals in a group thread's diff.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RepoDiff {
    pub repo: String,
    pub from: String,
    pub to: String,
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
    /// Branch state of this member's worktree at diff time (see `WorktreeHead`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<WorktreeHead>,
}

/// A deselected member whose original checkout changed during a turn of a
/// group worktree thread (see `EventPayload::OutsideRepoChanged`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct OutsideRepoChange {
    /// Member path, relative to the project folder.
    pub repo: String,
    pub name: String,
    /// Absolute path of the original checkout that changed.
    pub source_path: String,
    /// Files `git status --porcelain` reported changed at the end of the turn.
    #[serde(default)]
    pub dirty_files: u32,
    /// HEAD moved during the turn (a commit, checkout or reset).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub head_moved: bool,
}

/// Files a turn's tool records show it edited outside the thread's folder
/// (see `EventPayload::OutsideEditsDetected`). The turn diff cannot show
/// them, so clients say so quietly instead of looking like nothing changed.
/// Only paths the turn's own tool records named are counted; shell writes
/// are not tracked, so this is a detected count, never a complete one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct OutsideEdits {
    /// Distinct edited paths outside the thread's folder.
    pub files: u32,
    /// The folders those paths sit in, first seen first, capped; the file
    /// count above is never capped.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<String>,
    /// More folders than `folders` lists.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub more_folders: bool,
}

/// A GitHub pull request a turn created or pushed to (see `EventPayload::PullRequestLinked`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PullRequestLink {
    pub owner: String,
    pub repo: String,
    pub number: u64,
    /// `https://github.com/<owner>/<repo>/pull/<number>`.
    pub url: String,
    pub reason: PullRequestLinkReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestLinkReason {
    /// `gh pr create` printed its URL, or Koko's Create pull request opened it.
    Created,
    /// The turn pushed to a branch that has an open pull request.
    Pushed,
}

/// How a thread's latest turn ended, for the attention list (#178). Deterministic: every field is a
/// recorded fact of that turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TurnRecap {
    pub turn_id: TurnId,
    pub outcome: TurnRecapOutcome,
    /// Files the turn changed, from its checkpoint. Absent when the thread has no checkpoint for the
    /// turn (no git repository, a group thread, or snapshots off): unknown, never a measured zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_changed: Option<u32>,
    /// How long the turn ran. Absent for a failure that reported no duration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// When the turn ended.
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TurnRecapOutcome {
    /// Finished, nothing waiting.
    Completed,
    /// Finished, and the thread waits on the person: an approval or a question.
    Waiting,
    /// Ended in an error, with or without a reply.
    Failed,
    /// Stopped before it finished.
    Stopped,
}

/// Last daemon-owned harness update attempt, and what the daily version check
/// found. Persisted across client reconnects.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdate {
    pub kind: ProviderKind,
    pub status: HarnessUpdateStatus,
    pub message: String,
    /// The installed version: the CLI's own `--version` line from the last update or version check.
    pub version: Option<String>,
    /// When the updater last ran.
    pub checked_at: Option<DateTime<Utc>>,
    /// The newest version published for this installation's channel, from the daily version check.
    /// Absent before the first check, when checks are off, or when the install has no feed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// `latest_version` is newer than the installed version.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub update_available: bool,
    /// How the harness on this machine was installed, which decides the feed and the updater.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<HarnessInstall>,
    /// When the version check last asked the feed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_checked_at: Option<DateTime<Utc>>,
    /// When the updater that is running now started. Absent unless `status` is `updating`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<DateTime<Utc>>,
    /// How far the running step is, for an updater that prints a percentage. Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<u8>,
}

impl HarnessUpdate {
    /// A record for a harness nothing has been checked for yet.
    pub fn unchecked(kind: ProviderKind) -> Self {
        Self {
            kind,
            status: HarnessUpdateStatus::NotChecked,
            message: "Not checked yet".into(),
            version: None,
            checked_at: None,
            latest_version: None,
            update_available: false,
            install: None,
            latest_checked_at: None,
            started_at: None,
            progress_percent: None,
        }
    }
}

/// How a harness was installed on a machine, found by resolving the binary on PATH.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HarnessInstall {
    /// The vendor's native installer with its own versions folder (Claude Code).
    Native,
    /// A standalone release package (Codex).
    Standalone,
    /// The vendor's install script (Antigravity, Grok Build, pi, Oh My Pi, OpenCode, Cursor).
    Script,
    /// A global npm (or pnpm, Yarn, Bun) package.
    Npm,
    /// A Homebrew formula or cask.
    Homebrew,
    /// A Scoop app (Windows).
    Scoop,
    /// nix, mise, asdf or rtx: updated through the version manager.
    VersionManager,
    /// A custom binary or a layout Koko does not recognise.
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HarnessUpdateStatus {
    NotChecked,
    Waiting,
    Updating,
    Updated,
    Current,
    Unsupported,
    Failed,
}

/// The daemon's own update state. The daemon replaces its binary from the
/// GitHub release feed and restarts under its service manager; persisted so
/// clients see the same record after a reconnect or the restart itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DaemonUpdate {
    /// Identity retained across the replacement process and its reconnect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub busy_thread: Option<String>,
    pub status: DaemonUpdateStatus,
    pub message: String,
    /// Version of the running daemon.
    pub current_version: String,
    /// Newest published version, once a check has succeeded.
    pub latest_version: Option<String>,
    pub checked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DaemonUpdateStatus {
    NotChecked,
    Checking,
    Current,
    Available,
    Waiting,
    Updating,
    Restarting,
    Unsupported,
    Failed,
}

/// Authoritative context occupancy, distinct from cumulative billable tokens.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProviderUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<ContextUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Vec<UsageLimit>>,
    /// The prompt cache the last request of the latest turn left warm. Absent
    /// for harnesses that report nothing Koko can estimate from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache: Option<PromptCache>,
}

/// How long the provider keeps a turn's prompt cache, and when it lapses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PromptCache {
    /// Seconds an entry lives after a request reads or writes it. `None`: unknown
    /// (Claude served the request fully from cache and the session never said).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u64>,
    /// When the cache written or read by the turn's last request expires.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    /// The TTL is the provider's documented default, not read from the response.
    #[serde(default)]
    pub estimated: bool,
}

impl PromptCache {
    /// A cache of `ttl_seconds` refreshed by a request at `at`.
    pub fn from_request(ttl_seconds: u64, at: DateTime<Utc>, estimated: bool) -> Self {
        Self { ttl_seconds: Some(ttl_seconds), expires_at: Some(at + chrono::Duration::seconds(ttl_seconds as i64)), estimated }
    }

    /// The provider did not say how long the cache lives.
    pub fn unknown() -> Self {
        Self { ttl_seconds: None, expires_at: None, estimated: false }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ContextUsage {
    pub used_tokens: u64,
    pub window_tokens: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct UsageLimit {
    pub name: String,
    pub used_percent: f64,
    pub window_minutes: Option<u64>,
    pub resets_at: Option<i64>,
    /// The harness's own words for the reset when they could not be read as a
    /// time, such as `Dec 19, 3:10am (Asia/Jakarta)`. Clients show it as is.
    /// Absent whenever `resets_at` is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_text: Option<String>,
}

impl UsageLimit {
    /// Carry the reset over from a newer reading of the same window at `now`
    /// (Unix seconds). A reported time wins and clears any text. Reported text
    /// replaces a time that has passed, but not one still ahead. A reading that
    /// reports neither keeps what was known.
    pub fn take_reset_from(&mut self, newer: &UsageLimit, now: i64) {
        match (newer.resets_at, &newer.resets_text) {
            (Some(at), _) => {
                self.resets_at = Some(at);
                self.resets_text = None;
            }
            (None, Some(_)) if self.resets_at.is_some_and(|at| at > now) => {}
            (None, Some(text)) => {
                self.resets_at = None;
                self.resets_text = Some(text.clone());
            }
            (None, None) => {}
        }
    }
}

/// A provider question that does not pause the running turn.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AsyncQuestion {
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_null_options")]
    pub options: Vec<String>,
}

fn deserialize_null_options<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AsyncQuestionRequest {
    pub id: String,
    pub questions: Vec<AsyncQuestion>,
}

#[cfg(test)]
mod orchestration_tests {
    use super::*;

    #[test]
    fn antigravity_is_a_provider_kind_with_its_own_binary() {
        assert!(ProviderKind::ALL.contains(&ProviderKind::Antigravity));
        let kind: ProviderKind = "antigravity".parse().unwrap();
        assert_eq!((kind, kind.display_name(), kind.default_binary()), (ProviderKind::Antigravity, "Antigravity", "agy"));
        assert_eq!(serde_json::to_value(kind).unwrap(), "antigravity");
        for kind in ProviderKind::ALL {
            assert_eq!(kind.as_str().parse::<ProviderKind>().unwrap(), kind);
        }
    }

    #[test]
    fn acp_parses_but_stays_out_of_the_native_list() {
        // Older daemons can't read `acp`: everything that loops over the native harnesses (and much
        // of it reaches other machines) must never name it.
        assert!(!ProviderKind::ALL.contains(&ProviderKind::Acp));
        assert_eq!(ProviderKind::EVERY.last(), Some(&ProviderKind::Acp));
        assert_eq!(ProviderKind::EVERY[..ProviderKind::ALL.len()], ProviderKind::ALL);
        assert_eq!("acp".parse::<ProviderKind>(), Ok(ProviderKind::Acp));
        assert_eq!(serde_json::to_value(ProviderKind::Acp).unwrap(), "acp");
        assert!(!ProviderKind::json_enum_or_null().as_array().unwrap().contains(&"acp".into()));
        // An account saved before ACP agents reads as before.
        let plain: ProviderAccount = serde_json::from_str(r#"{"name":"Work","directory":"/a"}"#).unwrap();
        assert_eq!(plain.acp, None);
    }

    #[test]
    fn grok_build_is_a_provider_kind_with_its_own_binary() {
        let kind: ProviderKind = "grok-build".parse().unwrap();
        assert_eq!((kind, kind.display_name(), kind.default_binary()), (ProviderKind::GrokBuild, "Grok Build", "grok"));
        assert_eq!(serde_json::to_value(kind).unwrap(), "grok-build");
    }

    #[test]
    fn muse_is_native_here_and_unknown_to_older_peers() {
        let kind: ProviderKind = "muse".parse().unwrap();
        assert_eq!((kind, kind.display_name(), kind.default_binary()), (ProviderKind::Muse, "Muse Code", "muse"));
        assert_eq!(serde_json::to_value(kind).unwrap(), "muse");
        let unread: Vec<_> = ProviderKind::EVERY.into_iter().filter(|kind| !kind.older_peers_read()).collect();
        assert_eq!(unread, [ProviderKind::Muse, ProviderKind::Acp]);
    }

    #[test]
    fn provider_model_traits_are_additive() {
        let plain: ProviderModel = serde_json::from_str(r#"{"id":"m","display_name":"M","is_default":false}"#).unwrap();
        assert!(plain.parameters.is_empty() && plain.variants.is_empty());
        let encoded = serde_json::to_value(&plain).unwrap();
        assert!(encoded.get("parameters").is_none() && encoded.get("variants").is_none());

        let rich: ProviderModel = serde_json::from_str(
            r#"{"id":"v1","display_name":"Opus","resolved_id":"opus","efforts":["low"],"default_effort":"low","is_default":false,
                "parameters":[{"id":"fast","label":"Fast","default":"false","values":[{"value":"false","label":"Off"},{"value":"true","label":"On"}]}],
                "variants":[{"id":"v1","params":{"fast":"false"},"efforts":["low"],"default_effort":"low"},{"id":"v2","params":{"fast":"true"}}]}"#,
        )
        .unwrap();
        assert_eq!(rich.parameters[0].values[1].label, "On");
        assert_eq!(rich.variants[1].params["fast"], "true");
        assert!(rich.variants[1].efforts.is_empty());
    }

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    #[test]
    fn thread_reference_text_tells_the_agent_how_to_read_and_message_the_thread() {
        let text = thread_reference_text(id(1), "Fix login", None, None);
        assert_eq!(
            text,
            format!("@thread[{}] Fix login (you can read it with koko_thread_read and message it with koko_thread_send)", id(1))
        );
        let named = thread_reference_text(id(1), "Fix login", Some("Claude Code · opus"), Some("/work/app"));
        assert_eq!(
            named,
            format!(
                "@thread[{}] Fix login (agent: Claude Code · opus, folder: /work/app) (you can read it with koko_thread_read and message it with koko_thread_send)",
                id(1)
            )
        );
    }

    #[test]
    fn pull_request_reference_text_names_the_pull_request_and_how_to_read_it() {
        let text = pull_request_reference_text("acme", "app", 42, "https://github.com/acme/app/pull/42", "Fix login");
        assert_eq!(
            text,
            "@pr[acme/app#42] Fix login (https://github.com/acme/app/pull/42; read it with `gh pr view 42` in that repository)"
        );
        let message = UserMessage {
            parts: vec![ContentPart::PullRequestReference {
                owner: "acme".into(),
                repo: "app".into(),
                number: 42,
                url: "https://github.com/acme/app/pull/42".into(),
                title: "Fix login".into(),
                project_id: None,
                repo_path: None,
            }],
        };
        assert_eq!(message.plain_text(), text);
        let encoded = serde_json::to_value(&message.parts[0]).unwrap();
        assert_eq!(encoded["type"], "pull_request_reference");
        assert!(encoded.get("project_id").is_none());
    }

    #[test]
    fn question_message_asks_for_a_reply_and_names_the_fallback() {
        let text = thread_message_text(id(9), Some(id(2)), "Parent", ThreadMessagePurpose::Question, None, "What is the port?");
        assert_eq!(
            text,
            format!(
                "Message from thread \"Parent\" ({}) · question · id {}:\nWhat is the port?\n\nReply with koko_thread_send to {} with purpose \"reply\" and reply_to \"{}\". If you do not, your final message this turn is sent back as the reply.",
                id(2),
                id(9),
                id(2),
                id(9)
            )
        );
    }

    #[test]
    fn reply_task_and_koko_warning_use_the_contract_wording() {
        let reply = thread_message_text(id(9), Some(id(2)), "Child", ThreadMessagePurpose::Reply, Some(id(7)), "8080");
        assert!(reply.starts_with(&format!(
            "Message from thread \"Child\" ({}) · reply · id {} · reply to {}:\n8080",
            id(2),
            id(9),
            id(7)
        )));
        assert!(reply.ends_with("\n\nNo acknowledgement needed."));

        let task = thread_message_text(id(9), Some(id(2)), "Parent", ThreadMessagePurpose::Task, None, "Do the thing");
        assert!(task.ends_with(":\nDo the thing"), "a task carries its own brief and no guidance: {task}");

        let warning = thread_message_text(id(9), None, "Koko", ThreadMessagePurpose::Warning, None, "stop");
        assert_eq!(warning, format!("Message from Koko · warning · id {}:\nstop\n\nNo acknowledgement needed.", id(9)));
    }

    fn item(workspace: DelegationWorkspace) -> AgentResultItem {
        AgentResultItem {
            task_id: id(3),
            thread_id: id(4),
            title: "Port the parser".into(),
            provider: ProviderKind::Codex,
            model: Some("gpt-5".into()),
            role: DelegationRole::Implementation,
            status: DelegationStatus::Completed,
            result: Some("Done. Tests pass.".into()),
            error: None,
            terminal_reason: None,
            workspace,
            branch: Some("koko/abc".into()),
            head_commit: Some("1234567".into()),
            base_commit: Some("abcdef0".into()),
            diffstat: Some(DiffStat { files: 2, additions: 10, deletions: 4 }),
            files_touched: vec!["a.rs".into(), "b.rs".into()],
            conflicts: Vec::new(),
        }
    }

    #[test]
    fn agent_results_list_each_agent_with_its_workspace_and_result() {
        let mut failed = item(DelegationWorkspace::Shared);
        failed.status = DelegationStatus::Failed;
        failed.result = None;
        failed.error = Some("boom".into());
        failed.files_touched.clear();
        failed.conflicts =
            vec![DelegationConflict { path: "src/x.rs".into(), owner_thread_id: id(5), at: chrono::DateTime::<Utc>::default() }];
        let text = agent_results_text(&[item(DelegationWorkspace::Worktree), item(DelegationWorkspace::Shared), failed]);
        assert!(text.starts_with("Results from 3 delegated agent(s):"));
        assert!(text.contains(&format!("- Port the parser (codex/gpt-5, implementation) — completed · task {} · thread {}", id(3), id(4))));
        assert!(
            text.contains(
                "branch koko/abc at 1234567, based on abcdef0, 2 files +10 −4. If your checkout is clean, merge the branch with git."
            ),
            "{text}"
        );
        assert!(text.contains("`git diff abcdef0..1234567 | git apply --3way`"), "{text}");
        let mut bare = item(DelegationWorkspace::Worktree);
        bare.base_commit = None;
        assert!(agent_results_text(&[bare]).contains("branch koko/abc at 1234567, 2 files +10 −4. Merge it with git."));
        assert!(text.contains("files touched: a.rs, b.rs"));
        assert!(text.contains("Result:\nDone. Tests pass."));
        assert!(text.contains(&format!("conflict: edited src/x.rs owned by thread {}", id(5))));
        assert!(text.contains("Error: boom"));
        assert!(text.ends_with("Integrate these results. For another round, delegate again with a full brief."));
    }

    #[test]
    fn a_named_terminal_reason_rides_the_receipt_text() {
        let mut quota = item(DelegationWorkspace::Shared);
        quota.status = DelegationStatus::Failed;
        quota.result = None;
        quota.error = Some("You've hit your usage limit.".into());
        quota.terminal_reason = Some(DelegationTerminalReason::QuotaExhausted);
        let mut model = item(DelegationWorkspace::Shared);
        model.status = DelegationStatus::Cancelled;
        model.result = None;
        model.error = Some("stopped while waiting".into());
        model.terminal_reason = Some(DelegationTerminalReason::ModelUnavailable);
        let text = agent_results_text(&[quota, model]);
        assert!(text.contains("Terminal reason: quota exhausted (quota_exhausted)"), "{text}");
        assert!(text.contains("Terminal reason: model unavailable (model_unavailable)"), "{text}");
        // Old payloads without the field still parse, and absence stays off the wire.
        let wire = serde_json::to_value(item(DelegationWorkspace::Shared)).unwrap();
        assert!(wire.get("terminal_reason").is_none());
        let restored: AgentResultItem = serde_json::from_value(wire).unwrap();
        assert_eq!(restored.terminal_reason, None);
    }

    #[test]
    fn interrupted_agents_show_their_error_next_to_the_partial_result() {
        let mut interrupted = item(DelegationWorkspace::Shared);
        interrupted.status = DelegationStatus::Interrupted;
        interrupted.result = Some("Waiting for sleep".into());
        interrupted.error = Some("interrupted by a Koko restart".into());
        let text = agent_results_text(&[interrupted]);
        assert!(text.contains("Error: interrupted by a Koko restart"), "{text}");
        assert!(text.contains("Result:\nWaiting for sleep"), "{text}");
    }

    #[test]
    fn cut_on_sentence_prefers_a_sentence_then_a_word_and_never_splits_a_character() {
        assert_eq!(cut_on_sentence("short", 10), ("short", false));
        assert_eq!(cut_on_sentence("One two. Three four five.", 16), ("One two.", true));
        assert_eq!(cut_on_sentence("alpha beta gamma delta", 14), ("alpha beta", true));
        assert_eq!(cut_on_sentence("ééééééé", 5), ("éé", true));
        // A dot inside a token ("v1.2") is not a sentence end.
        assert_eq!(cut_on_sentence("Use v1.2 now and later", 12), ("Use v1.2", true));
    }

    #[test]
    fn the_lead_copy_caps_results_and_messages_only() {
        assert!(ContentPart::Text { text: "x".into() }.lead_orchestration_text().is_none());
        let body = "Sentence one. ".repeat(300);
        let message = ContentPart::ThreadMessage {
            message_id: Uuid::nil(),
            from_thread_id: Some(Uuid::nil()),
            from_title: "Child".into(),
            purpose: ThreadMessagePurpose::Message,
            reply_to: None,
            body: body.clone(),
        };
        let full = message.orchestration_text().unwrap();
        let capped = message.lead_orchestration_text().unwrap();
        assert!(full.contains(&body) && capped.len() < full.len() / 2 && capped.contains("koko_thread_read"), "{capped}");
        let short = ContentPart::ThreadMessage {
            message_id: Uuid::nil(),
            from_thread_id: None,
            from_title: String::new(),
            purpose: ThreadMessagePurpose::Warning,
            reply_to: None,
            body: "tiny".into(),
        };
        assert_eq!(short.lead_orchestration_text(), short.orchestration_text(), "a short message is not changed");
    }

    #[test]
    fn orchestration_text_is_only_for_the_new_parts() {
        assert!(ContentPart::Text { text: "x".into() }.orchestration_text().is_none());
        assert!(ContentPart::AgentResults { items: Vec::new() }.orchestration_text().unwrap().starts_with("Results from 0"));
    }

    #[test]
    fn new_parts_roundtrip_and_plain_text_flattens_them() {
        let message = UserMessage {
            parts: vec![
                ContentPart::ThreadMessage {
                    message_id: id(1),
                    from_thread_id: Some(id(2)),
                    from_title: "Parent".into(),
                    purpose: ThreadMessagePurpose::Task,
                    reply_to: None,
                    body: "brief".into(),
                },
                ContentPart::AgentResults { items: vec![item(DelegationWorkspace::Shared)] },
            ],
        };
        let wire = serde_json::to_value(&message).unwrap();
        assert_eq!(wire["parts"][0]["type"], "thread_message");
        assert_eq!(wire["parts"][1]["type"], "agent_results");
        assert!(wire["parts"][0].get("reply_to").is_none());
        let restored: UserMessage = serde_json::from_value(wire).unwrap();
        assert_eq!(restored, message);
        let text = restored.plain_text();
        assert!(text.contains("brief") && text.contains("Results from 1 delegated agent(s):"));
    }

    #[test]
    fn thread_tags_normalize_to_their_bounds() {
        assert_eq!(
            normalize_thread_tags(&[" urgent ".into(), "Urgent".into(), "".into(), "waiting  on review".into()]),
            ["urgent", "waiting on review"]
        );
        assert_eq!(normalize_thread_tags(&["x".repeat(40)]), ["x".repeat(MAX_THREAD_TAG_CHARS)]);
        let many: Vec<String> = (0..12).map(|i| format!("tag-{i}")).collect();
        assert_eq!(normalize_thread_tags(&many).len(), MAX_THREAD_TAGS);
        assert!(normalize_thread_tags(&[]).is_empty());
    }

    #[test]
    fn thread_omits_delegation_when_absent_and_old_payloads_still_parse() {
        let now = Utc::now();
        let mut thread = serde_json::json!({
            "id": id(1), "project_id": id(2), "title": "t",
            "provider": { "kind": "codex", "instance": "default" },
            "permission_mode": "supervised", "status": "idle", "cwd": "/",
            "pinned": false, "created_at": now, "updated_at": now, "last_seq": 0
        });
        let parsed: Thread = serde_json::from_value(thread.clone()).unwrap();
        assert!(parsed.delegation.is_none());
        assert!(parsed.tags.is_empty(), "a payload from before tags parses as untagged");
        assert!(serde_json::to_value(&parsed).unwrap().get("delegation").is_none());
        assert!(serde_json::to_value(&parsed).unwrap().get("tags").is_none(), "untagged stays off the wire");
        thread["delegation"] = serde_json::json!({
            "task_id": id(3), "operation_id": id(4), "parent_thread_id": id(5), "depth": 1,
            "role": "research", "workspace": "worktree", "status": "interrupted", "started_at": now
        });
        let parsed: Thread = serde_json::from_value(thread).unwrap();
        let delegation = parsed.delegation.unwrap();
        assert_eq!(delegation.status, DelegationStatus::Interrupted);
        assert_eq!(delegation.workspace, DelegationWorkspace::Worktree);
        assert!(delegation.owns.is_empty() && delegation.files_touched.is_empty());
    }

    #[test]
    fn orchestration_settings_default_and_partial_parse() {
        assert_eq!(
            Settings::default().orchestration,
            OrchestrationSettings { max_active_children: 4, lead_max_children: 6, max_depth: 2, ..Default::default() }
        );
        let settings: Settings = serde_json::from_value(serde_json::json!({ "orchestration": { "max_depth": 3 } })).unwrap();
        assert_eq!(
            settings.orchestration,
            OrchestrationSettings { max_active_children: 4, lead_max_children: 6, max_depth: 3, ..Default::default() }
        );
        let legacy: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(legacy.orchestration, OrchestrationSettings::default());
    }

    fn role(kind: ProviderKind, model: &str) -> RoleDefault {
        RoleDefault { provider: Some(ProviderInstance::default_for(kind)), model: Some(model.into()), effort: None }
    }

    #[test]
    fn coordinator_settings_default_and_resolve_project_then_global_then_builtin() {
        let builtin = OrchestrationSettings::default().effective_for(None);
        assert_eq!(builtin.lead_autonomy, LeadAutonomy::ProposeLarge);
        assert_eq!(builtin.lead_workspace, DelegationWorkspace::Shared);
        assert!(!builtin.lead_push_without_asking && builtin.role_defaults.is_empty());
        assert_eq!(builtin.lead_max_children, 6);

        // Old settings files have none of the new fields.
        let global: OrchestrationSettings = serde_json::from_value(serde_json::json!({
            "lead_autonomy": "propose_first",
            "lead_max_children": 4,
            "role_defaults": { "research": { "provider": { "kind": "codex", "instance": "default" }, "model": "fast" }, "review": { "model": "m" } }
        }))
        .unwrap();
        assert_eq!(global.lead_workspace, DelegationWorkspace::Shared, "an absent field takes its default");
        let project = CoordinatorOverrides {
            lead_autonomy: Some(LeadAutonomy::Act),
            lead_push_without_asking: Some(true),
            role_defaults: [(DelegationRole::Research, role(ProviderKind::ClaudeCode, "opus"))].into_iter().collect(),
            ..Default::default()
        };
        let effective = global.effective_for(Some(&project));
        assert_eq!(effective.lead_autonomy, LeadAutonomy::Act, "project beats global");
        assert_eq!(effective.lead_max_children, 4, "unset project fields fall back to the global value");
        assert!(effective.lead_push_without_asking);
        assert_eq!(
            effective.role_defaults[&DelegationRole::Research],
            role(ProviderKind::ClaudeCode, "opus"),
            "a project role replaces the global entry"
        );
        assert_eq!(effective.role_defaults[&DelegationRole::Review].model.as_deref(), Some("m"), "other roles keep the global entry");
        assert_eq!(global.effective_for(None).lead_autonomy, LeadAutonomy::ProposeFirst);
    }

    #[test]
    fn coordinator_overrides_validate_and_round_trip_without_empty_fields() {
        assert!(CoordinatorOverrides::default().is_empty());
        assert_eq!(serde_json::to_value(CoordinatorOverrides::default()).unwrap(), serde_json::json!({}));
        let general = CoordinatorOverrides {
            role_defaults: [(DelegationRole::General, role(ProviderKind::Codex, "x"))].into_iter().collect(),
            ..Default::default()
        };
        assert!(general.validate().unwrap_err().contains("general"));
        assert!(CoordinatorOverrides { lead_max_children: Some(0), ..Default::default() }.validate().is_err());
        assert!(CoordinatorOverrides { lead_max_children: Some(17), ..Default::default() }.validate().is_err());
        assert!(CoordinatorOverrides { rotation_budget_tokens: Some(49_999), ..Default::default() }.validate().is_err());
        for ok in [0, 50_000, 400_000] {
            assert!(CoordinatorOverrides { rotation_budget_tokens: Some(ok), ..Default::default() }.validate().is_ok(), "{ok}");
        }
        assert_eq!(OrchestrationSettings::default().effective_for(None).rotation_budget_tokens, DEFAULT_ROTATION_BUDGET_TOKENS);
        let off = CoordinatorOverrides { rotation_budget_tokens: Some(0), ..Default::default() };
        assert_eq!(OrchestrationSettings::default().effective_for(Some(&off)).rotation_budget_tokens, 0, "a project can turn it off");
        let blank = CoordinatorOverrides {
            role_defaults: [(DelegationRole::Test, RoleDefault { model: Some("  ".into()), ..Default::default() })].into_iter().collect(),
            ..Default::default()
        };
        assert!(blank.validate().is_err());
        let ok =
            CoordinatorOverrides { lead_workspace: Some(DelegationWorkspace::Worktree), lead_max_children: Some(3), ..Default::default() };
        assert!(ok.validate().is_ok() && !ok.is_empty());
        assert_eq!(serde_json::from_value::<CoordinatorOverrides>(serde_json::to_value(&ok).unwrap()).unwrap(), ok);
    }

    fn card(tool_name: &str, input: serde_json::Value) -> ApprovalRequest {
        ApprovalRequest {
            id: Uuid::nil(),
            thread_id: Uuid::nil(),
            turn_id: Uuid::nil(),
            tool_call_id: None,
            tool_name: tool_name.into(),
            input,
            summary: String::new(),
            suggestions: vec![],
            created_at: Utc::now(),
            questions: Vec::new(),
        }
    }

    #[test]
    fn proposal_cards_only_accept_their_own_kind_of_answer() {
        let brief = card(COORDINATOR_BRIEF_TOOL, serde_json::json!({ "text": "Draft", "replaces": false }));
        assert!(brief.is_user_input());
        assert!(brief.validate_decision(&ApprovalDecision::Submit { response: serde_json::json!({ "text": " Final wording " }) }).is_ok());
        assert!(brief.validate_decision(&ApprovalDecision::Deny { reason: None }).is_ok());
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "text": "" }),
            serde_json::json!({ "text": "  " }),
            serde_json::json!({ "text": 5 }),
            serde_json::json!({ "text": "x".repeat(MAX_BRIEF_BYTES + 1) }),
        ] {
            assert!(brief.validate_decision(&ApprovalDecision::Submit { response: bad }).is_err());
        }
        assert!(brief.validate_decision(&ApprovalDecision::AllowOnce).is_err(), "a proposal needs a wording or a decline");
        assert_eq!(
            brief.redacted_decision(&ApprovalDecision::Submit { response: serde_json::json!({ "text": "t" }) }),
            ApprovalDecision::Submit { response: serde_json::json!({ "text": "t" }) }
        );

        let settings = card(
            COORDINATOR_SETTINGS_TOOL,
            serde_json::json!({ "reason": "r", "changes": [
                { "path": "lead_autonomy", "label": "Autonomy", "old": "propose_large", "new": "act" },
                { "path": "role_defaults.research", "label": "Research model", "old": null, "new": { "model": "m" } }
            ] }),
        );
        assert!(settings.is_user_input());
        assert!(
            settings
                .validate_decision(&ApprovalDecision::Submit { response: serde_json::json!({ "accepted": ["role_defaults.research"] }) })
                .is_ok()
        );
        assert!(
            settings
                .validate_decision(&ApprovalDecision::Submit {
                    response: serde_json::json!({ "accepted": ["lead_autonomy", "role_defaults.research"] })
                })
                .is_ok()
        );
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "accepted": [] }),
            serde_json::json!({ "accepted": ["lead_workspace"] }),
            serde_json::json!({ "accepted": [3] }),
            serde_json::json!({ "accepted": "lead_autonomy" }),
        ] {
            assert!(settings.validate_decision(&ApprovalDecision::Submit { response: bad }).is_err());
        }
        assert!(settings.validate_decision(&ApprovalDecision::AllowAlways).is_err());
    }

    #[test]
    fn elicitation_secret_fields_are_detected_conservatively() {
        let secret = |key: &str, spec: serde_json::Value| is_secret_elicitation_field(key, &spec);
        assert!(secret("value", serde_json::json!({ "type": "string", "format": "password" })));
        assert!(secret("value", serde_json::json!({ "type": "string", "format": "Password" })));
        assert!(secret("value", serde_json::json!({ "type": "string", "writeOnly": true })));
        for key in [
            "password",
            "user_password",
            "passwd",
            "api_key",
            "apiKey",
            "APIKey",
            "apikey",
            "access_token",
            "authToken",
            "client_secret",
            "private_key",
            "accessKey",
            "credentials",
            "dbCredential",
        ] {
            assert!(secret(key, serde_json::json!({ "type": "string" })), "{key}");
        }
        assert!(secret("value", serde_json::json!({ "type": "string", "title": "API key" })));
        assert!(secret("value", serde_json::json!({ "type": "string", "description": "Paste your access token" })));
        assert!(secret("value", serde_json::json!({ "type": "string", "description": "The client secret from the dashboard" })));
        for (key, spec) in [
            ("name", serde_json::json!({ "type": "string" })),
            ("email", serde_json::json!({ "type": "string", "format": "email" })),
            ("url", serde_json::json!({ "type": "string", "format": "uri" })),
            ("date", serde_json::json!({ "type": "string", "format": "date" })),
            ("username", serde_json::json!({ "type": "string" })),
            ("user_name", serde_json::json!({ "type": "string", "title": "Username" })),
            ("monkey", serde_json::json!({ "type": "string" })),
            ("keyboard", serde_json::json!({ "type": "string" })),
            ("secretary", serde_json::json!({ "type": "string", "title": "Secretary name" })),
            ("token_count", serde_json::json!({ "type": "integer" })),
            ("description", serde_json::json!({ "type": "string", "description": "Describe the token's display name" })),
            ("color", serde_json::json!({ "type": "string", "enum": ["Blue", "Red"] })),
            ("confirm", serde_json::json!({ "type": "boolean", "title": "Use the saved password?" })),
            ("api_key", serde_json::json!({ "type": "string", "enum": ["saved", "new"] })),
        ] {
            assert!(!secret(key, spec), "{key}");
        }
    }

    #[test]
    fn elicitation_secret_values_are_redacted_in_stored_copies() {
        let form = card(
            "mcp_elicitation",
            serde_json::json!({ "message": "Connect", "requestedSchema": { "type": "object", "required": ["name", "api_key"], "properties": {
                "name": { "type": "string" },
                "api_key": { "type": "string" },
                "password": { "type": "string", "format": "password" },
                "nested": { "type": "object", "properties": { "token": { "type": "string" }, "label": { "type": "string" } } }
            } } }),
        );
        let live = ApprovalDecision::Submit {
            response: serde_json::json!({ "action": "accept", "content": { "name": "Ada", "api_key": "sk-live-123", "password": "hunter2", "nested": { "token": "tok-9", "label": "keep" }, "extra_secret": "shh" } }),
        };
        assert!(form.validate_decision(&live).is_ok());
        let stored = form.redacted_decision(&live);
        assert_eq!(
            stored,
            ApprovalDecision::Submit {
                response: serde_json::json!({ "action": "accept", "content": { "name": "Ada", "api_key": REDACTED_SECRET, "password": REDACTED_SECRET, "nested": { "token": REDACTED_SECRET, "label": "keep" }, "extra_secret": REDACTED_SECRET } })
            }
        );
        // The live decision is untouched: the requesting server still receives the real values.
        let ApprovalDecision::Submit { response } = &live else { unreachable!() };
        assert_eq!(response["content"]["api_key"], "sk-live-123");
        // A normalized-answers copy is redacted too.
        let normalized = ApprovalDecision::Submit {
            response: serde_json::json!({ "koko_answers": [{ "id": "api_key", "answers": ["sk-live-123"] }, { "id": "name", "answers": ["Ada"] }] }),
        };
        assert_eq!(
            form.redacted_decision(&normalized),
            ApprovalDecision::Submit {
                response: serde_json::json!({ "koko_answers": [{ "id": "api_key", "answers": [REDACTED_SECRET] }, { "id": "name", "answers": ["Ada"] }] })
            }
        );
        // Without a schema, form content cannot be shown safe and is fully replaced.
        let bare = card("mcp_elicitation", serde_json::json!({ "message": "Name" }));
        assert_eq!(
            bare.redacted_decision(&ApprovalDecision::Submit {
                response: serde_json::json!({ "action": "accept", "content": { "name": "Ada" } })
            }),
            ApprovalDecision::Submit { response: serde_json::json!({ "action": "accept", "content": { "name": REDACTED_SECRET } }) }
        );
    }

    #[test]
    fn approval_detail_redacts_credential_values_and_keeps_the_shape() {
        let mut request = card(
            "Bash",
            serde_json::json!({
                "command": format!("API_KEY=live-value-1 curl -H 'Authorization: Bearer {}' -H 'Cookie: session=cookie-value-3' https://user:url-value-4@example.test/deploy?token=query-value-5&region=eu --api-key flag-value-6 && make deploy", ["bearer", "value-2"].join("-")),
                "env": { "DEPLOY_KEY": "env-value-7", "REGION": "eu" },
                "headers": { "Authorization": "Bearer header-value-8", "Accept": "application/json" },
                "api_key": "field-value-9",
                "nested": [{ "name": "DB_PASSWORD", "value": "pair-value-10" }, ["SIGNING_KEY", "tuple-value-11"]],
                "argv": ["deploy", "--token", "argv-value-12", "--region", "eu"],
                "description": "Deploy with the saved password",
                "secret": true,
                "token_count": 42
            }),
        );
        request.summary = "run: API_KEY=summary-value-13 make deploy".into();
        request.suggestions = vec![
            serde_json::json!({ "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "API_KEY=rule-value-14 make:*" }] }),
        ];
        let shown = request.redacted_detail();
        let text = serde_json::to_string(&shown).unwrap();
        for value in [
            "live-value-1",
            "bearer-value-2",
            "cookie-value-3",
            "pass-value-4",
            "query-value-5",
            "flag-value-6",
            "env-value-7",
            "header-value-8",
            "field-value-9",
            "pair-value-10",
            "tuple-value-11",
            "argv-value-12",
            "summary-value-13",
            "rule-value-14",
        ] {
            assert!(!text.contains(value), "{value} leaked in {text}");
        }
        // The shape stays readable: names, host, flags and ordinary values survive.
        assert_eq!(
            shown.input["command"],
            "API_KEY=[redacted] curl -H 'Authorization: Bearer [redacted]' -H 'Cookie: [redacted]' https://[redacted]@example.test/deploy?token=[redacted]&region=eu --api-key [redacted] && make deploy"
        );
        assert_eq!(shown.input["env"], serde_json::json!({ "DEPLOY_KEY": REDACTED_SECRET, "REGION": REDACTED_SECRET }));
        assert_eq!(shown.input["headers"]["Accept"], "application/json");
        assert_eq!(shown.input["description"], "Deploy with the saved password");
        assert_eq!(shown.input["secret"], true, "a masked-prompt flag is not a credential");
        assert_eq!(shown.input["token_count"], 42);
        assert_eq!(shown.summary, "run: API_KEY=[redacted] make deploy");
        // Idempotent: a stored copy read back and shown again is unchanged.
        assert_eq!(serde_json::to_string(&shown.redacted_detail()).unwrap(), text);
    }

    #[test]
    fn approval_detail_keeps_form_schemas_and_daemon_card_names() {
        // A form schema names its secret fields; the schema itself is not a
        // credential, but a default value inside it is.
        let form = card(
            "mcp_elicitation",
            serde_json::json!({ "message": "Connect", "requestedSchema": { "type": "object", "required": ["api_key"], "properties": {
                "api_key": { "type": "string", "title": "API key", "default": "default-value-1" },
                "name": { "type": "string", "title": "Name" }
            } } }),
        );
        let shown = form.redacted_detail();
        assert_eq!(shown.input["requestedSchema"]["properties"]["api_key"]["title"], "API key");
        assert_eq!(shown.input["requestedSchema"]["properties"]["api_key"]["default"], REDACTED_SECRET);
        assert_eq!(shown.input["requestedSchema"]["required"], serde_json::json!(["api_key"]));
        // A secret-request card names the variable it will write; that name
        // is the point of the card and stays.
        let secret = card(
            SECRET_REQUEST_TOOL,
            serde_json::json!({ "label": "Stripe key", "reason": "Billing", "env_key": "STRIPE_KEY", "file": ".env", "replaces": true }),
        );
        assert_eq!(secret.redacted_detail().input, secret.input);
        // Known token shapes go even under a name that says nothing.
        let pasted = card("Bash", serde_json::json!({ "command": "deploy --with sk-live-abcdefghijklmnop" }));
        assert_eq!(pasted.redacted_detail().input["command"], "deploy --with [redacted]");
    }

    #[test]
    fn a_system_row_flattens_to_its_text_and_parses_back() {
        let row = ContentPart::SystemRow {
            kind: SystemRowKind::CoordinatorSetup,
            text: "Setup started".into(),
            schedule_id: None,
            context: None,
        };
        assert_eq!(
            serde_json::to_value(&row).unwrap(),
            serde_json::json!({ "type": "system_row", "kind": "coordinator_setup", "text": "Setup started" })
        );
        let message = UserMessage { parts: vec![row.clone(), ContentPart::Text { text: " and my words".into() }] };
        assert_eq!(message.plain_text(), "Setup started and my words");
        assert_eq!(row.orchestration_text().as_deref(), Some("Setup started"));
    }
}

/// Delivery through one native child's next tool callback. Pending is not delivered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SubagentMessageStatus {
    Pending,
    Delivered,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SubagentMessage {
    pub id: MessageId,
    pub thread_id: ThreadId,
    pub root_thread_id: ThreadId,
    pub task_id: String,
    /// Daemon-local admitted process. Never reuse this input in a replacement session.
    pub native_task_id: String,
    pub session_instance_id: uuid::Uuid,
    pub turn_id: TurnId,
    pub message: UserMessage,
    pub status: SubagentMessageStatus,
    pub error: Option<String>,
    pub parent_message_id: Option<MessageId>,
    pub parent_queued: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[cfg(test)]
mod compaction_settings_tests {
    use super::*;

    #[test]
    fn an_accounts_own_choice_wins_over_the_global_one() {
        let mut settings = Settings {
            compaction: CompactionSettings { idle: IdleCompaction::BeforeCacheExpires, ..Default::default() },
            ..Default::default()
        };
        let claude = settings.providers.entry(ProviderKind::ClaudeCode).or_default();
        claude.idle_compaction.insert("work".into(), IdleCompaction::Never);
        let work = ProviderInstance { kind: ProviderKind::ClaudeCode, instance: "work".into() };
        assert_eq!(settings.idle_compaction_for(&work), IdleCompaction::Never);
        assert_eq!(
            settings.idle_compaction_for(&ProviderInstance::default_for(ProviderKind::ClaudeCode)),
            IdleCompaction::BeforeCacheExpires
        );
        // Another harness's account of the same name keeps the global choice.
        assert_eq!(
            settings.idle_compaction_for(&ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() }),
            IdleCompaction::BeforeCacheExpires
        );
        assert_eq!(Settings::default().idle_compaction_for(&work), IdleCompaction::WhenYouReturn, "the default is When you return");
    }

    #[test]
    fn the_threshold_is_empty_or_between_100k_and_1m() {
        let with = |tokens: Option<u64>| {
            CompactionSettings {
                auto_compact_tokens: tokens.map(|tokens| (ProviderKind::ClaudeCode, tokens)).into_iter().collect(),
                ..Default::default()
            }
            .validate()
        };
        assert!(with(None).is_ok());
        assert!(with(Some(100_000)).is_ok() && with(Some(1_000_000)).is_ok());
        assert!(with(Some(99_999)).unwrap_err().contains("between 100 000 and 1 000 000"));
        assert!(with(Some(1_000_001)).is_err());
    }

    #[test]
    fn old_settings_files_read_as_when_you_return_with_the_harness_threshold() {
        let settings: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.compaction, CompactionSettings::default());
        let json = serde_json::to_value(CompactionSettings {
            idle: IdleCompaction::BeforeCacheExpires,
            auto_compact_tokens: [(ProviderKind::Codex, 300_000)].into_iter().collect(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({ "idle": "before_cache_expires", "auto_compact_tokens": { "codex": 300_000 } }));
    }

    #[test]
    fn background_compaction_is_off_by_default_and_only_for_harnesses_with_a_safe_path() {
        let settings: CompactionSettings = serde_json::from_str("{}").unwrap();
        assert!(!settings.background_for(ProviderKind::ClaudeCode), "off by default");
        assert_eq!(settings.background_start_percent(), DEFAULT_BACKGROUND_START_PERCENT);
        let on = CompactionSettings {
            background: [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Cursor].into_iter().collect(),
            ..Default::default()
        };
        assert!(on.background_for(ProviderKind::ClaudeCode));
        assert!(on.background_for(ProviderKind::Codex));
        assert!(!on.background_for(ProviderKind::Cursor), "a harness without a safe native path keeps today's behavior");
        assert!(!on.background_for(ProviderKind::Pi), "off unless listed");
        assert_eq!(
            serde_json::to_value(&on).unwrap(),
            serde_json::json!({ "idle": "when_you_return", "background": ["claude-code", "codex", "cursor"] })
        );
    }

    #[test]
    fn background_compaction_notices_read_like_the_client_sizes() {
        assert_eq!(token_size(312_000), "312K");
        assert_eq!(token_size(1_000_000), "1M");
        assert_eq!(token_size(1_250_000), "1.3M");
        assert_eq!(token_size(750), "750");
        assert_eq!(background_compaction_text(160_000, Some(18_400)), "Compacted in the background: 160K → 18K tokens");
        assert_eq!(background_compaction_text(160_000, None), "Compacted in the background from 160K tokens");
        assert_eq!(
            background_compaction_discarded_text(BackgroundCompactionDiscard::Reverted),
            "Background compaction not used: the conversation was rewound"
        );
    }

    #[test]
    fn the_acp_idle_limit_resolves_per_flavor() {
        use std::time::Duration;
        let flavor = Some(Duration::from_secs(15 * 60));
        assert_eq!(AcpIdleLimit::ProviderDefault.resolve(flavor), flavor, "the flavor keeps its own bound");
        assert_eq!(AcpIdleLimit::ProviderDefault.resolve(None), None, "a flavor with no bound stays unbounded");
        assert_eq!(AcpIdleLimit::FiveMinutes.resolve(flavor), Some(Duration::from_secs(5 * 60)));
        assert_eq!(AcpIdleLimit::TwoHours.resolve(None), Some(Duration::from_secs(120 * 60)), "a fixed choice bounds every flavor");
        assert_eq!(AcpIdleLimit::Off.resolve(flavor), None, "off removes the watchdog");
        assert_eq!(serde_json::to_value(AcpIdleLimit::ProviderDefault).unwrap(), serde_json::json!("provider_default"));
        assert_eq!(serde_json::to_value(AcpIdleLimit::Off).unwrap(), serde_json::json!("off"));
        // A settings document from before the setting reads as the provider default.
        let settings: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(settings.acp_idle_limit, AcpIdleLimit::ProviderDefault);
    }

    #[test]
    fn interaction_modes_steer_without_granting_permission() {
        assert_eq!(InteractionMode::default(), InteractionMode::Default);
        assert!(InteractionMode::Default.instruction().is_none(), "default is today's behavior, unsteered");
        assert!(InteractionMode::Default.allows_mutation() && InteractionMode::Debug.allows_mutation());
        assert!(!InteractionMode::Plan.allows_mutation(), "only Plan forbids mutation");
        let plan = InteractionMode::Plan.instruction().unwrap();
        assert!(plan.contains("planning only") && plan.contains("proposed plan"));
        assert!(plan.contains("plan-approval prompt") && plan.contains("a chat message"), "only the provider's prompt approves: {plan}");
        assert!(plan.contains("same turn"), "an approval implements in the same turn");
        let debug = InteractionMode::Debug.instruction().unwrap();
        assert!(debug.contains("reproduce") && debug.contains("original symptom") && debug.contains("no extra permission"));
        for mode in InteractionMode::ALL {
            assert_eq!(InteractionMode::from_stored(Some(mode.as_str())), mode);
            assert_eq!(serde_json::to_value(mode).unwrap(), serde_json::json!(mode.as_str()));
        }
        assert_eq!(InteractionMode::from_stored(None), InteractionMode::Default);
        assert_eq!(InteractionMode::from_stored(Some("from-a-newer-koko")), InteractionMode::Default, "unknown reads as default");
    }

    #[test]
    fn only_the_exact_plan_approval_form_counts() {
        let card = |tool: &str, input: serde_json::Value| ApprovalRequest {
            id: Uuid::nil(),
            thread_id: Uuid::nil(),
            turn_id: Uuid::nil(),
            tool_call_id: None,
            tool_name: tool.into(),
            input,
            summary: String::new(),
            suggestions: vec![],
            created_at: Utc::now(),
            questions: vec![],
        };
        let exit = |options: serde_json::Value| {
            card(
                "AskUserQuestion",
                serde_json::json!({
                    "questions": [{ "question": "Proceed?", "options": [{ "label": "Proceed" }, { "label": "Refine" }] }],
                    "koko_plan_exit": { "approve_option_id": "proceed", "options": options }
                }),
            )
        };
        let answer = |value: &str| ApprovalDecision::Submit { response: serde_json::json!({ "answers": { "Proceed?": value } }) };
        let good = exit(serde_json::json!([{ "id": "proceed", "label": "Proceed" }, { "id": "refine", "label": "Refine" }]));
        assert!(good.is_plan_approval(&answer("Proceed")));
        assert!(!good.is_plan_approval(&answer("Refine")), "refining keeps Plan");
        assert!(!good.is_plan_approval(&ApprovalDecision::Deny { reason: None }), "cancelling keeps Plan");
        let duplicate = exit(serde_json::json!([{ "id": "proceed", "label": "Proceed" }, { "id": "proceed", "label": "Refine" }]));
        assert!(!duplicate.is_plan_approval(&answer("Proceed")), "duplicate option ids are malformed, never guessed");
        let unmarked = card("AskUserQuestion", serde_json::json!({ "questions": [] }));
        assert!(!unmarked.is_plan_approval(&answer("Proceed")), "an ordinary question never flips Plan");
        let plan_card = card("ExitPlanMode", serde_json::json!({ "plan": "1. Do it" }));
        assert!(plan_card.is_plan_approval(&ApprovalDecision::AllowOnce));
        assert!(!plan_card.is_plan_approval(&ApprovalDecision::Deny { reason: Some("Refine".into()) }));
    }

    #[test]
    fn the_background_start_is_between_50_and_95_percent() {
        let with = |percent| CompactionSettings { background_start_percent: Some(percent), ..Default::default() }.validate();
        assert!(with(50).is_ok() && with(95).is_ok());
        assert!(with(49).unwrap_err().contains("between 50% and 95%"));
        assert!(with(96).is_err());
    }

    #[test]
    fn reset_text_fills_in_only_where_no_time_is_ahead() {
        let limit = |resets_at: Option<i64>, text: Option<&str>| UsageLimit {
            name: "This week".into(),
            used_percent: 4.0,
            window_minutes: Some(10080),
            resets_at,
            resets_text: text.map(str::to_string),
        };
        let reset = |l: &UsageLimit| (l.resets_at, l.resets_text.clone());
        let text = || Some("Dec 25, 4pm".to_string());
        let mut known = limit(Some(200), None);
        known.take_reset_from(&limit(None, Some("Dec 25, 4pm")), 100);
        assert_eq!(reset(&known), (Some(200), None), "a time still ahead beats text");
        known.take_reset_from(&limit(None, Some("Dec 25, 4pm")), 300);
        assert_eq!(reset(&known), (None, text()), "text replaces a time that passed");
        known.take_reset_from(&limit(None, None), 300);
        assert_eq!(reset(&known), (None, text()), "a reading without a reset keeps the text");
        known.take_reset_from(&limit(Some(900), None), 300);
        assert_eq!(reset(&known), (Some(900), None), "a reported time clears the text");
        let wire = serde_json::to_value(&known).unwrap();
        assert!(wire.get("resets_text").is_none(), "absent text stays off the wire: {wire}");
        let old: UsageLimit = serde_json::from_str(r#"{"name":"5h","used_percent":1.0,"window_minutes":300,"resets_at":null}"#).unwrap();
        assert_eq!(old.resets_text, None, "limits stored before the field still read");
    }

    #[test]
    fn transcript_user_pal_mentions_and_consultation_round_trip() {
        let at = Utc::now();
        let legacy_user: TranscriptEntry = serde_json::from_value(serde_json::json!({
            "role": "user",
            "id": MessageId::from_u128(1),
            "turn_id": TurnId::from_u128(2),
            "seq": 3,
            "message": UserMessage::text("hi"),
            "at": at,
        }))
        .unwrap();
        assert!(matches!(&legacy_user, TranscriptEntry::User { pal_mentions, .. } if pal_mentions.is_empty()));
        assert!(serde_json::to_value(&legacy_user).unwrap().get("pal_mentions").is_none());

        let consultation = TranscriptEntry::PalConsultation {
            id: uuid::Uuid::from_u128(10),
            source_message_id: MessageId::from_u128(1),
            turn_id: TurnId::from_u128(2),
            at,
            seq: 4,
            pal_id: uuid::Uuid::from_u128(20),
            pal_name: "Riri".into(),
            pal_avatar: Some(crate::PalAvatar::Emoji { emoji: "🦊".into() }),
            pal_hue: Some(42),
            lane_thread_id: ThreadId::from_u128(30),
            text: "All set".into(),
            status: crate::PalConsultationStatus::Completed,
            error: None,
            duration_ms: Some(250),
            tools: vec![crate::PalConsultationToolActivity {
                id: "t1".into(),
                name: "grep".into(),
                summary: "found 2 hits".into(),
                completed: true,
                is_error: false,
            }],
        };
        let wire = serde_json::to_value(&consultation).unwrap();
        assert_eq!(wire["role"], "pal_consultation");
        assert!(wire.get("error").is_none());
        let restored: TranscriptEntry = serde_json::from_value(wire).unwrap();
        assert!(matches!(
            restored,
            TranscriptEntry::PalConsultation { status: crate::PalConsultationStatus::Completed, ref text, ref tools, .. }
                if text == "All set" && tools.len() == 1
        ));
    }
}
