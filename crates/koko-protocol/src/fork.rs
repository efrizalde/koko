//! Fork to a machine (ADE-86 M3 / F1, design §7.1).
//!
//! A fork gives another machine a copy of a thread's work: a hand-off note, the fork branch and a
//! snapshot of the uncommitted changes. Both threads stay live. The whole fork is one outbox item
//! (`OutboxKind::Fork`), so an offline machine receives it when it returns. `threads.fork_note` shows
//! the note to edit, `threads.fork_to_machine` queues the fork, and `peer.fork` is what the source
//! machine says to the target once it is online. The branch itself travels with `peer.git.bundle` and
//! `peer.git.import`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    ForkConversation, ForkEnvironment, GroupWork, MachineId, Origin, OutboxItem, PermissionMode, ProviderKind, RepoIdentity, Thread,
    ThreadId, TurnId,
};

/// The error `data` of a `peer.fork` that needs the fork branch first (`"needs": "bundle"`); the same
/// word `peer.delegate` uses.
pub use crate::outbox::NEEDS_BUNDLE as FORK_NEEDS_BUNDLE;

/// `threads.fork_note`: the hand-off note Koko would send for this thread, so a client can show it in
/// a sheet and let the user edit it before forking.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkNoteParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkNoteResult {
    pub note: String,
}

/// `threads.fork_to_machine`: queue a fork of `thread_id` for `machine`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkToMachineParams {
    pub thread_id: ThreadId,
    /// The target machine's name or id.
    pub machine: String,
    /// Picks one of the target's projects when more than one has this repository: an id, a name or a path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Also push the fork branch to `origin`. Off by default: the repository may be public.
    #[serde(default)]
    pub push_origin: bool,
    /// The hand-off note the user edited. Omit to send the note `threads.fork_note` shows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_note: Option<String>,
    /// Title of the new thread; defaults to the source's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The harness for the new thread; defaults to the source's when the target has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The new thread's permission mode, which also caps it. Defaults to the source thread's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// The target has no checkout of the repository yet: add the project there first (folder and env files), then go on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provision: Option<crate::ProvisionChoice>,
    /// Reuse the same key to make a repeated request return the first fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkToMachineResult {
    pub operation_id: Uuid,
    /// The queued outbox item; its `result` holds the new thread once it is delivered.
    pub item: OutboxItem,
    pub target_name: String,
    /// The fork branch in the source checkout (`koko/fork-<short id>`).
    pub branch: String,
    /// The commit the branch points to: the snapshot of the work.
    pub commit: String,
    /// The note that was sent.
    pub handoff_note: String,
}

/// `peer.fork`: A asks B to open the forked thread. The branch was imported with `peer.git.import`
/// first when B asked for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerForkParams {
    /// A's operation id. B namespaces it by the origin, so a repeat finds the first thread.
    pub operation_id: Uuid,
    /// `kind: fork`, the source thread and the permission cap. B replaces the machine with the session's.
    pub origin: Origin,
    /// The source thread's title, for the new thread's first message and default title.
    pub source_title: String,
    /// The person's tags on the source thread; the fork starts with a copy it
    /// can then edit independently. Absent from an older daemon.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// The source thread's persistent goal (#114); the fork inherits a copy
    /// it can then edit independently. Absent from an older daemon, and
    /// ignored by one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<crate::methods::ThreadGoal>,
    /// The hand-off note, which becomes the new thread's first message together with the link back.
    pub handoff_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The repository, to find the matching checkout on B.
    pub repo: RepoIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The fork branch's name on A; B uses the same name for its worktree.
    pub branch: String,
    /// The commit the branch points to. For a group, the primary member's.
    pub commit: String,
    /// A group project's fork: every member's snapshot. `repo` and `commit` are then the first member's, and
    /// `branch` is the name each member's branch has on A and its worktree gets on B.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupWork>,
    pub provider: ProviderKind,
    /// The user named the harness, so B must not swap it for another.
    #[serde(default)]
    pub provider_chosen: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub permission_mode: PermissionMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerForkResult {
    pub thread_id: ThreadId,
    pub machine_id: MachineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    /// The branch the new thread's worktree is on.
    pub branch: String,
    /// The harness the thread runs, which differs from the request only when B lacked the default.
    pub provider: ProviderKind,
}

/// `threads.fork`: branch a thread on this machine from one settled turn
/// ("Fork from here"), or from its last settled turn when `turn_id` is
/// absent (the whole-thread fork). The new thread imports the transcript
/// only through that turn and shows a source divider at the boundary. The
/// source thread is never changed.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkParams {
    pub thread_id: ThreadId,
    /// The settled turn the fork's history ends at. Absent forks through
    /// the thread's last settled turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    /// Where the fork runs: its own worktree at the boundary checkpoint, or
    /// the source's current folder.
    pub environment: ForkEnvironment,
    /// Create a side chat that stays under the source thread in the desktop UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat: Option<bool>,
    /// Title of the new thread; defaults to the source's title with a
    /// "(fork)" suffix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The new thread's permission mode. Absent inherits the source's,
    /// except a side chat, which defaults to `supervised` so its turns
    /// ask before mutating anything until the person promotes the chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// Reuse the same key to make a repeated request return the first fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsForkResult {
    /// The new thread, with its `forked_from` lineage set.
    pub thread: Thread,
    /// How the provider conversation carries over. `native` forks the
    /// provider session at the boundary on the first send; if that fails,
    /// the first send falls back to reconstruction and the lineage updates.
    pub conversation: ForkConversation,
}

/// The link from the new thread back to its source: `koko://thread/<machine>/<thread>`.
pub fn thread_link(machine_id: &str, thread_id: ThreadId) -> String {
    format!("koko://thread/{machine_id}/{thread_id}")
}
