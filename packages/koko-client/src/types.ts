// Wire types for the koko daemon protocol, hand-derived from
// crates/koko-protocol/src/{rpc,auth,model,event,methods}.rs.
//
// Shapes mirror serde exactly:
// - `#[serde(tag = "kind")]` events, `tag = "type"` content parts,
//   `tag = "decision"` approvals, `tag = "role"` transcript entries.
// - Enums are kebab-case (ProviderKind, PermissionMode, ThreadStatus) or
//   snake_case (Scope, StopReason, NoticeLevel, FileStatus).
// - `Option<T>` fields are `T | null` and may be absent when the Rust side
//   uses `skip_serializing_if`. We type both as optional-nullable.
//
// Cross-check against JSON Schema emitted by `cargo run -p koko-protocol --bin koko-schema`.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 4173;
export const EVENT_NOTIFICATION = "event";
export const EVENTS_READY_NOTIFICATION = "events.ready";
export const EVENTS_LAGGED_NOTIFICATION = "events.lagged";

// ---- ids ----

export type Uuid = string;
export type ProjectId = Uuid;
export const FREE_CHAT_PROJECT_ID: ProjectId = "00000000-0000-0000-0000-000000000001";
export const isFreeChatProject = (projectId: ProjectId): boolean => projectId === FREE_CHAT_PROJECT_ID;
export type ThreadId = Uuid;
export type OperationId = Uuid;
export type TurnId = Uuid;
export type MessageId = Uuid;
export type ApprovalId = Uuid;
export type SubscriptionId = Uuid;
export type AssetId = Uuid;
export type TerminalId = Uuid;
/** RFC 3339 timestamp. */
export type DateTime = string;
/** Monotonic per-daemon event sequence number. */
export type EventSeq = number;
/** serde_json::Value */
export type JsonValue = unknown;

// ---- rpc ----

export type RpcId = number | string;

export interface RpcRequest {
  jsonrpc: "2.0";
  id: RpcId;
  method: string;
  params?: JsonValue;
  /** Client-minted id for one mutating request, resent unchanged when its
   * reply is lost. The daemon runs it at most once per caller and replays
   * the original outcome. Absent on reads. */
  command_id?: string;
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: JsonValue;
}

export interface RpcError {
  code: number;
  message: string;
  /** Current daemons put `data.problem` on every error (`RpcErrorData`); other keys (`code`, `kind`, …) stay as they were. */
  data?: JsonValue;
}

/** The `data` of a daemon error: `problem` (on every error from current daemons) next to any method-specific keys. */
export interface RpcErrorData {
  problem?: Problem;
  [key: string]: JsonValue | Problem | undefined;
}

/**
 * What went wrong in terms a person can act on: an RPC error's `data.problem`. Clients prefer their own copy keyed
 * by `kind` and `subject`; `title` and `hint` are the daemon's fallback. Unknown kinds show the error's message.
 */
export interface Problem {
  kind: ProblemKind;
  /** What it is about, e.g. "gh". */
  subject?: string;
  title?: string;
  hint?: string;
  action?: ProblemAction;
  secondary?: ProblemAction;
  /** The full technical error, for a Details disclosure. */
  detail?: string;
  retryable?: boolean;
}
export type ProblemKind =
  | "tool_missing"
  | "signed_out"
  | "permission"
  | "offline"
  | "conflict"
  | "invalid_input"
  | "not_found"
  | "update_needed"
  | "internal";
/** `id`: what the client does (`install_tool`, `sign_in`, `retry`, ...); `params`: what it needs, e.g. `{ tool: "gh" }`. */
export interface ProblemAction {
  id: string;
  label: string;
  params?: { [key: string]: JsonValue };
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: RpcId;
  result?: JsonValue;
  error?: RpcError;
}

export type ServerFrame = RpcResponse | RpcNotification;

export const codes = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32002,
  NOT_FOUND: -32003,
  CONFLICT: -32004,
  PROVIDER_UNAVAILABLE: -32010,
  PROVIDER_ERROR: -32011,
  THREAD_BUSY: -32012,
  NOT_AVAILABLE: -32013,
  /** The connection had too many calls in flight. The call did not start, so repeating it is safe. */
  CAPACITY_EXCEEDED: -32014,
  /** A sensitive remote operation requires recent local step-up confirmation. */
  STEP_UP_REQUIRED: -32015,
  /** A resent mutating request may already have run, but its outcome is no
   * longer recorded. It is never run again under the same command id. */
  OUTCOME_UNKNOWN: -32016,
  /** An approval or question ticket was already answered by someone else. */
  ALREADY_RESOLVED: -32017,
} as const;

// ---- auth ----

// Agent is the restrictive default for paired clients. Operator and Admin are
// legacy elevated roles and require explicit consent when creating a pairing.
export type ClientRole = "viewer" | "agent" | "operator" | "admin";

export type Scope =
  | "orchestration_read"
  | "orchestration_operate"
  | "terminal_operate"
  | "review_write"
  | "access_read"
  | "access_write"
  | "accounts_write"
  | "network_read"
  | "network_admin"
  | MachineScope;

/**
 * @deprecated Bearer tokens in URL query parameters are rejected by the daemon;
 * use Authorization headers or single-use `/session` tickets (`?ticket=`).
 */
export const AUTH_QUERY_PARAM = "token";

// ---- model ----

export type ProviderKind =
  "claude-code" | "codex" | "opencode" | "pi" | "omp" | "cursor" | "antigravity" | "grok-build" | "muse" | "acp";

export const PROVIDER_DISPLAY_NAME: Record<ProviderKind, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "pi",
  omp: "Oh My Pi",
  cursor: "Cursor",
  antigravity: "Antigravity",
  "grok-build": "Grok Build",
  muse: "Muse Code",
  acp: "ACP agent",
};

/** A harness's name, also for a kind this client doesn't know yet (a newer daemon's). */
export const providerDisplayName = (kind: string): string =>
  (PROVIDER_DISPLAY_NAME as Record<string, string>)[kind] ?? kind;

/** The native harnesses: every kind but `acp`, whose accounts are each their own ACP agent. */
export const NATIVE_PROVIDER_KINDS = [
  "claude-code", "codex", "opencode", "pi", "omp", "cursor", "antigravity", "grok-build", "muse",
] as const satisfies readonly ProviderKind[];

export interface ProviderInstance {
  kind: ProviderKind;
  instance: string;
}

export type PermissionMode =
  "supervised" | "accept-edits" | "auto" | "full-access";

/**
 * How a turn itself should work, orthogonal to `PermissionMode` (#111):
 * `plan` inspects and proposes without mutating (approval-gated mutations are
 * refused), `debug` follows an evidence-first loop, `default` is today's
 * behavior. Persisted per thread; a send may override it for one turn.
 */
export type InteractionMode = "default" | "plan" | "debug";
/** Why the daemon itself changed a thread's interaction mode; only the daemon issues it. */
export type InteractionModeChangeReason = "plan_approved";

/** One effort an agent definitively refused. An absent `effort` means the
 * model takes no effort at all; an absent `model` means every model. */
export interface RefusedEffort {
  model?: string;
  effort?: string;
}

/** Picker values an agent definitively refused for one configuration.
 * Pickers re-read this when they open and stop offering the values;
 * uncertain failures are never recorded here. */
export interface PickerRefusals {
  models?: string[];
  efforts?: RefusedEffort[];
  modes?: PermissionMode[];
}

export interface ProviderAccount {
  name: string;
  directory: string;
  /** Palette key: blue | green | purple | pink | teal | amber. */
  color?: string | null;
  email?: string | null;
  plan?: string | null;
  /** The agent an account of the `acp` harness runs. */
  acp?: AcpAgent | null;
}
export type AcpAgentSource = "registry" | "override" | "local";
export interface AcpAgent {
  source: AcpAgentSource;
  registry_id?: string | null;
  version?: string | null;
  program: string;
  args?: string[];
  /** A key's value is a `koko-secret:` reference. */
  env?: Record<string, string>;
}
export interface SessionTarget { provider: ProviderInstance; model?: string | null; effort?: string | null }
export interface ThreadTargetState {
  target: SessionTarget;
  /** A manually chosen next-turn target is stored and differs from what the thread runs now. Absent on older daemons. */
  pending_next_turn?: boolean;
  /** Identity of the armed harness switch (#218); closing the thread without sending lapses exactly this arm. Absent when nothing is armed and on older daemons. */
  armed_switch_id?: string | null;
  native_session_id?: string | null;
  account_override: boolean;
  effective_permission_mode: PermissionMode;
  pending_permission_mode?: PermissionMode | null;
  quota_limited?: boolean;
  /** The account with the most limit left that is eligible: a local instance id of the thread's agent. Absent from older daemons. */
  suggested_account?: string | null;
  /** The thread is waiting for its own account's limit to reset and continues on it at this time. */
  waiting_until?: DateTime | null;
  /** The account the wait continues on: the thread's own. */
  waiting_account?: ProviderInstance | null;
  /** The thread's account isn't set up here, is signed out or its lender is away: sends fail until it is used elsewhere. */
  account_unavailable?: boolean;
}

export interface ProviderModel {
  /** Model selector accepted by the provider. */
  id: string;
  display_name: string;
  /** Concrete id an alias selector resolves to; sessions report this id. */
  resolved_id?: string | null;
  /** The harness's own one-line description, shown under the name. */
  description?: string | null;
  provider?: string | null;
  efforts?: string[];
  /** Whether the source reported this model's effort tiers at all. Empty
   * `efforts` without this means no tier information was provided, never
   * that the model takes no effort; empty with it means none to choose. */
  efforts_reported?: boolean;
  default_effort?: string | null;
  is_default?: boolean;
  /** Traits besides effort (context size, fast mode). One row per model; `variants` maps trait values to selectors. */
  parameters?: ModelParameter[];
  /** Selectable trait combinations. `id` on the row is the default one. */
  variants?: ModelVariant[];
  /** Whether the model accepts image input, when the harness reports it. Absent is unknown and never blocks. */
  image_input?: boolean | null;
  /** Whether the model accepts audio input, when the harness reports it. Absent is unknown: audio travels as a file reference and never blocks. */
  audio_input?: boolean | null;
}

export interface ModelParameter {
  id: string;
  label: string;
  values: ModelParameterValue[];
  /** Value of the row's default combination. */
  default: string;
}

export interface ModelParameterValue {
  value: string;
  label: string;
}

export interface ModelVariant {
  /** Model selector to send for this combination. */
  id: string;
  params: Record<string, string>;
  /** Empty means the row's efforts. */
  efforts?: string[];
  default_effort?: string | null;
}

export interface ProviderStatus {
  kind: ProviderKind;
  display_name: string;
  available: boolean;
  binary_path?: string | null;
  version?: string | null;
  unavailable_reason?: string | null;
  supported_permission_modes: PermissionMode[];
  supports_fork: boolean;
  supports_model_switch: boolean;
  supports_effort_switch?: boolean;
  supported_efforts?: string[];
  /** Models reported by the installed harness. Empty means no catalog. */
  models?: ProviderModel[];
  instances: string[];
}

export interface Project {
  id: ProjectId;
  name: string;
  /** Absolute path on the daemon host. */
  path: string;
  is_git: boolean;
  worktrees_default?: boolean | null;
  /** Prefix for this project's task keys, e.g. "ADE". */
  task_prefix?: string | null;
  /** When on, every new thread in the project also gets the project brief and an index of its notes at session start. */
  brief_in_all_threads: boolean;
  /** This project's overrides of the Coordinator settings; absent fields use the global value. See `effectiveCoordinatorSettings`. */
  coordinator?: CoordinatorOverrides | null;
  /** The space this project belongs to. Absent only for free chat and on daemons without spaces. */
  space_id?: SpaceId | null;
  /** `group` for a parent folder of several git repositories. Absent means single. See `isGroupProject`. */
  kind?: ProjectKind;
  /** Group members in order; the first is the primary (the group folder itself when it is a member, else the first by path). */
  members?: ProjectMember[];
  /** Top-level entries of the group folder copied into each new worktree container. */
  worktree_copy?: string[];
  /** Seed new worktrees with installed dependencies whose lockfiles match. Absent means on. */
  worktree_seed?: boolean;
  /** The user hid the "Add shared instructions" offer for this group. */
  instructions_offer_dismissed?: boolean;
  /** What identifies this repository across machines; absent until the first Git refresh. A group's is its primary member's. */
  repo?: RepoIdentity | null;
  /** A group's members' identities, sorted. */
  repos?: RepoIdentity[];
  /**
   * Additional folders anywhere on the daemon's machine, in display order (#997). The main folder (`path`) is never
   * listed and stays the project's identity, icon and default working directory. Absent means none. Only
   * `projects.roots.apply` changes it; a missing field is never a deletion. See `projectRoots`.
   */
  roots?: ProjectRoot[];
  /** Bumped by every `projects.roots.apply`; absent means 0. Send it back as `expected_revision`. */
  roots_revision?: number;
  created_at: DateTime;
  updated_at: DateTime;
}

export type ProjectRootId = string;
/** What an agent may do in an additional folder. Plain folders start read-only. */
export type RootAccess = "read_only" | "read_write";

/** One additional folder of a project: a Git checkout or a plain folder, attached by logical membership (#997). */
export interface ProjectRoot {
  /** Stable and opaque; a folder removed and added again gets a fresh id. */
  id: ProjectRootId;
  /** Unique within the project ignoring case; presentation only. */
  alias: string;
  /** The canonical absolute folder the user selected (never widened to its Git top level). */
  path: string;
  is_git?: boolean;
  /** The Git top level when `path` is a subfolder of a checkout. */
  git_top_level?: string | null;
  access?: RootAccess;
  /** `ok` or `missing`. */
  status: MemberStatus;
}

/** A thread's record of one additional folder, fixed when the thread starts and never widened. */
export interface ThreadRoot {
  root_id: ProjectRootId;
  alias: string;
  /** The project folder it came from. */
  source_path: string;
  /** Where the agent works on it: the folder itself, or its worktree. */
  effective_path: string;
  access: RootAccess;
  is_git?: boolean;
  worktree?: WorktreeInfo | null;
  base_branch?: string | null;
}

/** One additional folder chosen for a new thread; `access` may only narrow the project's. */
export interface ThreadRootChoice {
  root_id: ProjectRootId;
  access?: RootAccess | null;
}

export type RootProblemKind =
  | "not_absolute"
  | "not_found"
  | "not_directory"
  | "is_main"
  | "inside_main"
  | "contains_main"
  | "duplicate"
  | "overlaps"
  | "too_many"
  | "alias_taken"
  | "alias_invalid"
  | "unknown_root"
  | "project_cycle";

/** Most additional folders a project may have (64 roots with the main folder). */
export const PROJECT_ROOTS_MAX = 63;

export interface RootProblem {
  kind: RootProblemKind;
  /** A sentence the user can act on. */
  message: string;
  /** The selected folder this one conflicts with. */
  conflict_path?: string | null;
}

export interface ProjectsRootsPreviewParams {
  project_id: ProjectId;
  /** Absolute directories on the daemon host, in the order picked. */
  paths: string[];
  /** The folders already in the editor's draft; absent means the saved folders. */
  draft?: string[] | null;
}

export interface RootCandidate {
  /** As sent. */
  path: string;
  canonical?: string | null;
  /** Suggested alias, unique among the project's folders and this batch. */
  alias: string;
  is_git?: boolean;
  git_top_level?: string | null;
  branch?: string | null;
  /** Suggested access: read and write for a Git checkout, read-only for a plain folder. */
  access?: RootAccess;
  existing_root_id?: ProjectRootId | null;
  /** Why it cannot be added; absent when it can. */
  problem?: RootProblem | null;
}

export interface ProjectsRootsPreviewResult {
  /** One per sent path, same order. */
  candidates: RootCandidate[];
  revision: number;
  /** The main folder is gone from the daemon's machine, so the editor offers Locate for it. Absent from an older daemon means unknown. */
  main_missing?: boolean;
}

/** Point a missing main folder at its new home (`projects.locate_main`). Needs `PROJECT_ROOTS_LOCATE_MAIN_FEATURE`. */
export interface ProjectsLocateMainParams {
  project_id: ProjectId;
  /** Absolute folder on the daemon host: the main folder's new home. */
  path: string;
  /** Additional folders already in the editor's draft; absent means the saved folders. */
  draft?: string[] | null;
}

export interface RootDraft {
  /** A saved folder's id to keep it; absent for a new folder. */
  id?: ProjectRootId | null;
  /** The saved path keeps a kept folder; a different path is Locate, its new home. Needs `PROJECT_ROOTS_LOCATE_FEATURE`. */
  path: string;
  alias?: string | null;
  access?: RootAccess;
}

/** The complete list; a saved folder left out is removed (files untouched). `CONFLICT` with `data.revision` when stale. */
export interface ProjectsRootsApplyParams {
  project_id: ProjectId;
  expected_revision: number;
  roots: RootDraft[];
}

/** One entry of a rejected `projects.roots.apply`'s `data.problems`. */
export interface RootIssue {
  /** Index into the sent `roots`. */
  index: number;
  root_id?: ProjectRootId | null;
  problem: RootProblem;
}

export type ProjectKind = "single" | "group";
/** `missing`: the folder is gone; `not_git`: it exists but is no longer a repository. */
export type MemberStatus = "ok" | "missing" | "not_git";

/** One git repository of a group project. */
export interface ProjectMember {
  /** '/'-separated, relative to `Project.path`; "." is the group folder itself. */
  path: string;
  /** Last path component, or the group folder's name for "."; disambiguated with the parent segment when two clash. */
  name: string;
  status: MemberStatus;
}

/** A group thread's record of one member, fixed when the thread starts. */
export interface ThreadMember {
  /** Relative to the project folder and to the thread cwd. */
  path: string;
  name: string;
  /** False when left out of a worktree chat: no worktree; the agent treats `source_path` as read-only. */
  included: boolean;
  /** Absolute path of the member's checkout when the thread started. */
  source_path: string;
  /** Worktree mode: this member's worktree inside the container (branch `koko/<thread-id>`). */
  worktree?: WorktreeInfo | null;
  /** Branch the worktree forked from (worktree) or checked out at start (local). */
  base_branch?: string | null;
  base_commit?: string | null;
  worktree_state?: WorktreeState | null;
  /** Missing or not a repository when the thread started, so not available to it. */
  missing?: boolean;
}

export type SpaceId = Uuid;
export type SpaceColor = "blue" | "green" | "purple" | "pink" | "teal" | "amber" | "red" | "graphite";
export type SpaceLogo =
  | { kind: "initials" }
  /** A slug from the client's curated set; clients that do not know it draw initials. */
  | { kind: "icon"; icon: string }
  /** A square 128×128 PNG the daemon derived from an upload (`GET /assets/{id}`). */
  | { kind: "image"; asset_id: AssetId };

/** A group of projects (work, personal…). Every project except free chat is in exactly one. */
export interface Space {
  id: SpaceId;
  /** 1–32 characters, trimmed; unique ignoring case. */
  name: string;
  color: SpaceColor;
  logo: SpaceLogo;
  /** 0-based order in the rail. */
  position: number;
  /** Exactly one space is the default: it can be renamed and restyled but not deleted. Daemons before 0.15.0 omit it. */
  is_default?: boolean;
  created_at: DateTime;
  updated_at: DateTime;
}

export type ThreadStatus =
  "idle" | "running" | "awaiting-approval" | "failed" | "archived";

/**
 * A durable problem that keeps a thread from being read normally. Names
 * the failure class only, never stored content.
 */
export type ThreadProblem = "stored_event_unreadable";

export interface WorktreeInfo {
  path: string;
  branch: string;
}

export interface Thread {
  id: ThreadId;
  project_id: ProjectId;
  /** Real Koko thread relationships; provider-native tasks stay separate. */
  parent_thread_id?: ThreadId | null;
  coordinator_project_id?: ProjectId | null;
  title: string;
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode: PermissionMode;
  status: ThreadStatus;
  /**
   * Set when startup recovery found this thread's stored events unreadable.
   * Only recovery writes it; status is `failed`, or `archived` for an
   * archived thread, or `idle` after unarchiving one. Wording lives in
   * `threadProblem.ts`.
   */
  problem?: ThreadProblem | null;
  worktree?: WorktreeInfo | null;
  cwd: string;
  provider_session_id?: string | null;
  pinned: boolean;
  created_at: DateTime;
  updated_at: DateTime;
  /** Sequence of the last event on this thread. */
  last_seq: EventSeq;
  /**
   * Set when this thread mirrors one provider-native subagent. It is read-only,
   * `parent_thread_id` is the thread (or subagent) that launched it, and it must
   * stay out of ordinary thread lists. See `isSubagentThread`.
   */
  subagent?: SubagentInfo | null;
  /**
   * True exactly when `subagent` is set: the thread only records a provider
   * subagent's work and refuses sends. Listings carry this marker so agents
   * and clients never treat the thread as sendable; send to
   * `parent_thread_id` instead.
   */
  read_only?: boolean;
  /**
   * Set when another thread delegated this one with `koko_agent_delegate`.
   * Unlike a subagent it is a normal, writable thread; `parent_thread_id` is the
   * delegating thread. Hidden from ordinary thread lists like subagents.
   */
  delegation?: DelegationInfo | null;
  /**
   * Group threads: the members this thread started with, in project order. Never
   * changes when the project's members change. For a group worktree thread
   * `worktree.path` and `cwd` are the container holding one worktree per member.
   */
  members?: ThreadMember[];
  /** Additional project folders this thread may use, fixed when it starts (#997). Absent: only its working folder. */
  roots?: ThreadRoot[];
  /**
   * Set when another machine started this thread (a remote delegation). Only a daemon sets it,
   * from the live session, and it never changes. Absent for work the user started here.
   */
  origin?: Origin | null;
  /**
   * Set on the hidden, read-only thread a machine keeps for one thread of another machine: it records
   * that thread's forwarded tool calls. Never listed (see `isInboundThread`); reached from the calling
   * tool row ("Ran on satyamas") and from Settings → Machines.
   */
  inbound?: InboundInfo | null;
  /** Set while "Continue on…" moves this thread (`departing`: it takes no messages) and after it moved (`departed`: read-only, with a link). */
  moved?: MoveInfo | null;
  /** Set while the thread is settled, by hand or after the `older_after` auto-settle time. Only the daemon sets it; group with `splitOlder`. */
  older_at?: string | null;
  /** The person chose "Never auto-settle" for this thread. */
  keep_out_of_older?: boolean;
  /** Set while snoozed until a deadline (#47): out of the active and needs-attention lists until it wakes. */
  snoozed_until?: string | null;
  /** Snoozed with no deadline; only Wake or an early-wake event brings it back. Never with `snoozed_until`. */
  snoozed_indefinitely?: boolean;
  /** When the last timed snooze reached its deadline: clients restore unread and remind at most once per value. */
  snooze_woke_at?: string | null;
  /**
   * How the last finished turn asks for the reader (#990), persisted on the thread so cached lists group
   * like live ones: `silent` (a quiet scheduled check, an idle compaction) never needs attention,
   * `notify` follows the ordinary unread rules. Absent: no policy, ordinary rules apply.
   */
  last_turn_attention?: TurnAttentionPolicy | null;
  /** The latest turn's recap for the attention list (#178): built from turn facts by the daemon, cleared when a new turn starts. */
  recap?: TurnRecap;
  /**
   * Plain text of the latest completed main-agent reply, Markdown stripped and cut to about 240 characters with
   * "…". Filled on `threads.list`, `threads.get` and peer list snapshots, never on a thread inside an event: keep
   * the listed value when a row arrives without it.
   */
  latest_reply_preview?: string | null;
  /**
   * The manually chosen next-turn target (#496), only while it differs from what the thread runs
   * now. Filled on `threads.list`, `threads.get` and peer list snapshots, never on a thread inside
   * an event: keep the listed value when a row arrives without it. Absent on older daemons.
   */
  next_turn_target?: SessionTarget | null;
  /**
   * Set when this thread was started from a quoted selection in another
   * thread (#290): the source thread and message, for rendering the linkage
   * and jumping back. Written once at creation.
   */
  quoted_from?: QuotedFrom | null;
  /**
   * The diff layout chosen in this thread. Absent or null means the thread
   * follows the client's default layout.
   */
  diff_layout?: DiffLayout | null;
  /** The interaction mode chosen for this thread (#111). Absent means `default`. */
  interaction_mode?: InteractionMode;
  /**
   * The branch the checkout was on when this thread last ran, for a local
   * (non-worktree, single-repository) thread. Clients compare it with the
   * checkout's current branch and warn before a send resumes the thread on
   * a different one. Absent for worktree and group threads, a detached or
   * non-git checkout, and threads that have not run since this was recorded.
   */
  branch?: string | null;
  /**
   * Set while this thread is archived because the thread named here was
   * archived and this finished child went with it (#457). Restoring that
   * thread brings back exactly the children carrying its id.
   */
  archived_with?: ThreadId | null;
  /**
   * The person's own labels for organizing the sidebar (#307). Absent when
   * untagged; only `threads.update` writes them and they never reach the
   * agent. At most 8 tags of 24 characters (`threadTags.ts`).
   */
  tags?: string[];
  /**
   * Set when this thread was forked from another thread's settled turn: the
   * source, the boundary turn, and how the provider conversation carried
   * over. Only the daemon sets it; the source thread is never changed.
   */
  forked_from?: ForkLineage | null;
  /**
   * Set when this thread is one run of a model comparison (#42): siblings
   * started from the same prompt share the id, for cross-linking. Written
   * once at creation; archiving one sibling never affects the others.
   */
  comparison_group_id?: string | null;
}

/** Where a thread started from a quoted selection came from (#290). */
export interface QuotedFrom {
  thread_id: ThreadId;
  /** The source message's event sequence in its thread. */
  seq: EventSeq;
  role: "user" | "assistant";
}

/** How a fork carried the provider conversation across the boundary. */
export type ForkConversation = "native" | "reconstructed";

/** Where a fork runs: its own worktree at the boundary, or the source's folder. */
export type ForkEnvironment = "worktree" | "local";

export interface ForkLineage {
  side_chat?: boolean | null;
  thread_id: ThreadId;
  turn_id: TurnId;
  title: string;
  conversation: ForkConversation;
  environment: ForkEnvironment;
}

/** How a thread's diffs are laid out: one column, or old and new side by side. */
export type DiffLayout = "unified" | "split";

/** How the last finished turn asks for the reader (#990). See `Thread.last_turn_attention`. */
export type TurnAttentionPolicy = "silent" | "notify";

export type DelegationRole = "implementation" | "research" | "review" | "design" | "test" | "general";
export type DelegationWorkspace = "shared" | "worktree";
export type DelegationStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** Why a delegated child ended, when Koko can name it. Present while a quota wait holds its receipt too. */
export type DelegationTerminalReason = "model_unavailable" | "quota_exhausted";
/** A delegated child's own worktree: `kept` stays on disk because it was dirty or unmerged. */
export type WorktreeState = "active" | "kept" | "removed";

export interface DiffStat {
  files: number;
  additions: number;
  deletions: number;
}

/**
 * A Coordinator delegation that used another harness or model than the default for its
 * role. `provider` and `model` are the default that was set aside; the child's own are on
 * its thread.
 */
export interface DefaultOverride {
  provider: ProviderInstance;
  model?: string | null;
  /** The Coordinator's reason, as it passed it in `override_reason`. */
  reason: string;
}

/** A shared-checkout edit that landed on a path a sibling delegation owns. */
export interface DelegationConflict {
  path: string;
  owner_thread_id: ThreadId;
  at: DateTime;
}

export interface DelegationInfo {
  /** Stable id agents use for this delegation. */
  task_id: Uuid;
  /** Idempotency key of the delegate call. */
  operation_id: Uuid;
  parent_thread_id: ThreadId;
  /** 1 for a direct child of a top-level thread. */
  depth: number;
  role: DelegationRole;
  workspace: DelegationWorkspace;
  /** Set when a Coordinator chose another harness or model than its role's default. */
  default_override?: DefaultOverride | null;
  /** Globs relative to the checkout root this child owns (shared only). */
  owns?: string[];
  status: DelegationStatus;
  /** The child's final assistant text of the completing turn (at most 16 KiB). */
  result?: string | null;
  error?: string | null;
  /** The named reason the child ended (or is held by a quota recovery wait). */
  terminal_reason?: DelegationTerminalReason | null;
  /** Repo-relative paths the child edited, at most 200. */
  files_touched?: string[];
  conflicts?: DelegationConflict[];
  /** Worktree: the snapshot commit it was seeded from. */
  base_commit?: string | null;
  /** Worktree: `koko/<child-id>`. */
  branch?: string | null;
  head_commit?: string | null;
  diffstat?: DiffStat | null;
  worktree_state?: WorktreeState | null;
  started_at: DateTime;
  completed_at?: DateTime | null;
  /** Whether the delegating parent has been handed this outcome. Absent on old rows (treated as true). */
  parent_notified?: boolean;
}

export type ThreadMessagePurpose = "task" | "message" | "question" | "reply" | "warning";
export type ThreadMessageDelivery = "queue" | "steer";
export type ThreadMessageState = "held" | "queued" | "steered" | "delivered" | "answered" | "dismissed" | "failed";
export type HeldResolution = "delivered" | "dismissed";

/** A message one thread sent another through `koko_thread_send`; the id is also the queued or steered message id. */
export interface ThreadMessageRecord {
  id: MessageId;
  operation_id: Uuid;
  /** Absent when Koko itself sent it. */
  from_thread_id?: ThreadId | null;
  to_thread_id: ThreadId;
  purpose: ThreadMessagePurpose;
  reply_to?: MessageId | null;
  body: string;
  /** Requested delivery. */
  delivery: ThreadMessageDelivery;
  state: ThreadMessageState;
  held_reason?: string | null;
  created_at: DateTime;
  updated_at: DateTime;
}

/** One delegated agent's outcome inside an `agent_results` part. */
export interface AgentResultItem {
  task_id: Uuid;
  thread_id: ThreadId;
  title: string;
  provider: ProviderKind;
  model?: string | null;
  role: DelegationRole;
  status: DelegationStatus;
  result?: string | null;
  error?: string | null;
  /** The named reason the child ended, when Koko can name it. */
  terminal_reason?: DelegationTerminalReason | null;
  workspace: DelegationWorkspace;
  branch?: string | null;
  /** Worktree only: the commit the child started from; apply `base_commit..head_commit` when the parent checkout is dirty. */
  base_commit?: string | null;
  head_commit?: string | null;
  diffstat?: DiffStat | null;
  /** At most 50. */
  files_touched?: string[];
  conflicts?: DelegationConflict[];
}

/** Subagent metadata of a read-only child thread; title, model and effort live on the thread. */
export interface SubagentInfo {
  /** Runtime task id in the parent thread; with `root_thread_id` it identifies the child. */
  task_id: string;
  /** The thread that owns the provider session. `tasks.stop` / `tasks.background` accept the child thread id. */
  root_thread_id: ThreadId;
  /** Turn of the root thread that launched it. */
  parent_turn_id: TurnId;
  tool_call_id?: string | null;
  provider_thread_id?: string | null;
  /** Provider agent type or role (`Explore`, `worker`). */
  agent_type?: string | null;
  status: RuntimeTaskStatus;
  backgrounded?: boolean;
  last_tool_name?: string | null;
  /** Latest provider progress or result summary as reported. */
  detail?: string | null;
  /** One live line while it works (latest activity, else `Using <tool>`). */
  progress?: string | null;
  /** First line of its final answer once it settled. */
  result?: string | null;
  usage?: Usage | null;
  /** Token count, tool uses and duration as the provider reports them. */
  stats?: RuntimeTaskStats;
  capabilities?: RuntimeTaskCapabilities;
  /** False when the harness reports only lifecycle: the transcript holds just the prompt and outcome. */
  transcript?: boolean;
  started_at: DateTime;
  completed_at?: DateTime | null;
}

// ---- coordinator ----

export interface CoordinatorGetParams {
  project_id: ProjectId;
}

export interface CoordinatorOpenParams {
  project_id: ProjectId;
  /** Used only when the Coordinator is created. */
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  /**
   * The user's opening words. When the Coordinator is created for a project without a
   * brief they become the user's first answer in its setup interview; with a brief the
   * daemon sends them as an ordinary first message. Never saved as the brief.
   */
  opening_message?: string | null;
  /** Older clients' name for `opening_message`, treated the same way. */
  initial_brief?: string | null;
  /** The id the Coordinator gets if this call creates it; ignored when the project has one. A repeat reports `created: true` again. */
  thread_id?: ThreadId;
  /** The client's id for the opening message. */
  message_id?: MessageId;
}

/** "Redo setup": start the Coordinator's setup interview again. Refused while it runs a turn. */
export interface CoordinatorSetupParams {
  project_id: ProjectId;
}

export interface CoordinatorOpenResult {
  thread: Thread;
  /** False when the project already had a Coordinator. */
  created: boolean;
}

export interface CoordinatorSwitchHarnessParams {
  project_id: ProjectId;
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
}

export interface CoordinatorRefreshContextParams {
  thread_id: ThreadId;
}

export interface CoordinatorRefreshContextResult {
  rotation_id: string;
}

/** Replace the handoff of the Coordinator's latest context refresh. */
export interface CoordinatorEditHandoffParams {
  thread_id: ThreadId;
  rotation_id: string;
  text: string;
}

/** Why a Coordinator's provider session was replaced. */
export type RotationReason = "budget" | "idle" | "manual" | "harness_switch";

/** Whether the old session wrote a handoff that passed validation. */
export type HandoffStatus = { status: "written" } | { status: "missing"; why: string };
/** Who wrote a harness switch's handoff summary (#218). */
export type HandoffSource = "previous_harness" | "transcript";

export interface RepoHead {
  repo: string;
  branch?: string | null;
  sha: string;
}

/** Counts of what Koko carried into a fresh Coordinator session. */
export interface RotationCarried {
  children: number;
  pull_requests: number;
  tasks: number;
  commits: number;
  head?: RepoHead[];
}

/** The harness and model on one side of a rotation. */
export interface HarnessRef {
  kind: ProviderKind;
  model?: string | null;
}

export interface ThreadReferencePart {
  type: "thread_reference";
  thread_id: ThreadId;
  title: string;
  project_id?: ProjectId | null;
  /** The referenced thread's agent ("Claude Code · opus") and working folder at pick time; the daemon prefers live values when it holds the thread. */
  agent?: string | null;
  folder?: string | null;
}

/** A pull request referenced with `#<number>`; the daemon resolves it on the thread's machine at send time. */
export interface PullRequestReferencePart {
  type: "pull_request_reference";
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  project_id?: ProjectId | null;
  /** Group projects: the member repository path. */
  repo_path?: string | null;
}

/** A message from another thread, or from Koko itself when `from_thread_id` is absent. Providers see flattened text. */
export interface ThreadMessagePart {
  type: "thread_message";
  /** The `thread_messages` row id; also the queued or steered message id. */
  message_id: MessageId;
  from_thread_id?: ThreadId | null;
  from_title: string;
  purpose: ThreadMessagePurpose;
  reply_to?: MessageId | null;
  body: string;
}

/** A batch of delegated-agent outcomes delivered to the delegating thread. */
export interface AgentResultsPart {
  type: "agent_results";
  items: AgentResultItem[];
}

/** Image or document bytes kept outside the event log in the owning daemon's `assets/<hash>` (#298). Fetch them from
 *  that machine with `GET /assets/{hash}`; events never carry a URL. Inside a stored tool result the base64 string it
 *  replaced becomes `{ koko_media: MediaRef }`. */
export interface MediaRef {
  /** Lowercase hex SHA-256 of the bytes. */
  hash: string;
  mime: string;
  size: number;
  /** How the replaced value was written; absent for plain base64. */
  encoding?: "base64" | "data_url";
}

export type ContentPart =
  | { type: "text"; text: string }
  | ThreadReferencePart
  | PullRequestReferencePart
  | ThreadMessagePart
  | AgentResultsPart
  | { type: "image"; media_type: string; data: string }
  /** Inline audio in its original format. The daemon writes this only into the provider's copy; stored messages keep the attachment. */
  | { type: "audio"; media_type: string; data: string; name?: string | null; duration_ms?: number | null }
  /** A large image stored outside the event log (0.24+). */
  | { type: "media"; media: MediaRef }
  | {
      type: "attachment";
      asset_id: AssetId;
      name: string;
      media_type: string;
      size: number;
      /** Playing time of an audio attachment, when the daemon read it from the file header. */
      duration_ms?: number | null;
    }
  | { type: "file_mention"; path: string }
  | { type: "skill"; name: string; path: string }
  | { type: "mention"; name: string; path: string; display_name?: string | null }
  | SystemRowPart;

/** What a `system_row` part announces. */
export type SystemRowKind = "coordinator_setup" | "coordinator_tidy_notes" | "schedule";

/**
 * A row Koko itself adds to a conversation, such as "Setup started". Clients draw it as
 * a small system row, never a user bubble; it may sit in front of the user's own parts.
 */
export interface SystemRowPart {
  type: "system_row";
  kind: SystemRowKind;
  text: string;
  /** The schedule that started this run (`kind: "schedule"`), when the run recorded it. Absent on older rows. */
  schedule_id?: string;
  /** Provider-only context for the row; clients never draw it. */
  context?: string | null;
}

export interface UserMessage {
  parts: ContentPart[];
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** The one-hour part of cache_write_tokens. A subset, never an addition. */
  cache_write_1h_tokens?: number;
  /** Reasoning tokens, already counted inside output_tokens. */
  reasoning_tokens?: number;
  /** The part of each total spent beyond the main agent loop: subagents, compaction, side requests. Subsets of the totals, never additions. */
  other_input_tokens?: number;
  other_output_tokens?: number;
  other_cache_read_tokens?: number;
  other_cache_write_tokens?: number;
  /** Some of this usage ran at the agent's fast speed tier, as the agent reported it. */
  fast?: boolean;
}

export type RuntimeTaskKind = "agent" | "process" | "monitor";
export type RuntimeTaskStatus =
  | "pending"
  | "running"
  | "waiting"
  | "stopping"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";

export type EventOrigin =
  | { kind: "root" }
  | { kind: "agent"; task_id: string; provider_thread_id?: string | null };

export interface RuntimeTaskCapabilities {
  stop: boolean;
  background: boolean;
}

export interface RuntimeTaskStats {
  token_count?: number | null;
  tool_uses?: number | null;
  duration_ms?: number | null;
  cpu_percent?: number | null;
  rss_kb?: number | null;
}

export interface RuntimeTask {
  id: string;
  thread_id: ThreadId;
  origin_turn_id: TurnId;
  started_seq: EventSeq;
  updated_seq: EventSeq;
  kind: RuntimeTaskKind;
  status: RuntimeTaskStatus;
  title: string;
  detail?: string | null;
  provider_type?: string | null;
  parent_id?: string | null;
  tool_call_id?: string | null;
  provider_thread_id?: string | null;
  model?: string | null;
  effort?: string | null;
  backgrounded: boolean;
  last_tool_name?: string | null;
  usage?: Usage | null;
  stats: RuntimeTaskStats;
  capabilities: RuntimeTaskCapabilities;
  started_at: DateTime;
  updated_at: DateTime;
  completed_at?: DateTime | null;
}

export type ThreadActivityState = "working" | "monitoring";

export interface ThreadActivitySummary {
  thread_id: ThreadId;
  state?: ThreadActivityState | null;
  active_agents: number;
  active_processes: number;
  active_monitors: number;
  /** Running delegated children; absent from older daemons. */
  active_children?: number;
  /** What this thread's oldest waiting request asks for. */
  pending_request?: PendingRequestKind | null;
  /** A delegated descendant waits on the user: `question` when any of them asks one. */
  pending_child_request?: PendingRequestKind | null;
}

/** Whether a waiting request asks the user to answer or to approve. */
export type PendingRequestKind = "approval" | "question";

/** One question of a request, in one shape for every harness (`koko_protocol::UserInputQuestion`). */
export interface UserInputQuestion {
  /** The key the answer goes under. */
  id: string;
  header?: string | null;
  /** Markdown. */
  question: string;
  options: UserInputOption[];
  multi_select: boolean;
  allow_custom: boolean;
  secret: boolean;
  /** The harness can take images and files with the answer. */
  attachments: boolean;
}

export interface UserInputOption {
  label: string;
  description?: string | null;
  /** Text or code shown while the option is focused. Markdown. */
  preview?: string | null;
  /** The harness's own id for the option (Cursor). */
  value?: string | null;
}

/** A file or picture sent with an answer. */
export interface UserInputAttachment {
  kind: "image" | "file" | "window";
  name: string;
  asset_id?: AssetId | null;
  /** Absolute path, for a file. */
  path?: string | null;
}

/** The answer to one question; sent as `{ koko_answers: UserInputAnswer[] }` and turned into the harness's own response by the daemon. */
export interface UserInputAnswer {
  id: string;
  answers: string[];
  attachments?: UserInputAttachment[];
}

/** The delegating agent that answered a request for the user. */
export interface RequestAnswerer {
  thread_id: ThreadId;
  title: string;
}

export const NORMALIZED_ANSWERS_KEY = "koko_answers";
/** `tool_name` of a question Cursor asks through `cursor/ask_question`. */
export const CURSOR_QUESTION_TOOL = "cursor_ask_question";

export interface ApprovalRequest {
  id: ApprovalId;
  thread_id: ThreadId;
  turn_id: TurnId;
  tool_call_id?: string | null;
  tool_name: string;
  input: JsonValue;
  /** One-line summary, e.g. `bash: git status`. */
  summary: string;
  suggestions: JsonValue[];
  created_at: DateTime;
  /** The questions in one shape for every harness; absent when it is not a question, or from an older daemon. */
  questions?: UserInputQuestion[];
}

/** `tool_name` of the daemon's card asking the user for one secret (`koko_request_secret`). `input` is a `SecretRequestInput`. The answer is `{ decision: "submit", response: { secret } }` or a deny; stored and broadcast copies carry `REDACTED_SECRET` instead of the value. */
export const SECRET_REQUEST_TOOL = "koko_request_secret";
/** What stored and broadcast copies of a secret answer contain instead of it. */
export const REDACTED_SECRET = "[redacted]";
/** Longest secret, in bytes, the daemon accepts. */
export const MAX_SECRET_BYTES = 16 * 1024;

/** The `input` of a `SECRET_REQUEST_TOOL` approval. */
export interface SecretRequestInput {
  /** Short name of the secret, shown as the card title. */
  label: string;
  /** Why the agent needs it, shown as the card body. */
  reason: string;
  /** The variable the daemon writes, e.g. `STRIPE_KEY`. */
  env_key: string;
  /** The file it is written to, relative to the thread workspace, e.g. `.env`. */
  file: string;
  /** The key is already in the file, so saving replaces its current value. */
  replaces: boolean;
  /** Hint for the empty field, if the agent gave one. */
  placeholder?: string | null;
}

/** `tool_name` of the daemon's card asking the user to point at something (`koko_request_pick`). `input` is a `PickRequestInput`. The answer is `{ decision: "submit", response }` with the picked target (shape per `PickKind`) or a deny. */
export const PICK_REQUEST_TOOL = "koko_request_pick";
/** Largest answer, in bytes of JSON, a pick card may submit. */
export const MAX_PICK_RESPONSE_BYTES = 48 * 1024;

/** What the user is asked to point at. */
export type PickKind = "preview_element" | "visual_element" | "file" | "folder" | "image" | "window";

/** The `input` of a `PICK_REQUEST_TOOL` approval. */
export interface PickRequestInput {
  kind: PickKind;
  /** What the agent needs, in a sentence the user can act on. */
  prompt: string;
}

/** `tool_name` of the daemon's sign-in card (`koko_request_login`). `input` is a `LoginRequestInput`. A client only answers with a deny (the decline row); every other step goes through `requests.act` and the card's `RequestProgress`. The daemon resolves the card with `{ status: "signed_in" | "already_signed_in", cli, account? }`. */
export const LOGIN_REQUEST_TOOL = "koko_request_login";
/** `tool_name` of the private card behind `koko askpass` (sudo, ssh and git prompts). `input` is a `PromptRequestInput`. Never answered automatically. The answer is `{ decision: "submit", response: { secret } }` (masked), `{ value }` (visible) or `{ confirmed }` (yes/no), or a deny; a `secret` is redacted in stored copies. */
export const PROMPT_REQUEST_TOOL = "koko_askpass";
/** `tool_name` of the daemon's macOS permission card (`koko_request_permission`). `input` is a `PermissionRequestInput`. A client only answers with a deny; the rest goes through `requests.act`. */
export const PERMISSION_REQUEST_TOOL = "koko_request_permission";
/** Longest askpass answer, in bytes. */
export const MAX_PROMPT_ANSWER_BYTES = 4096;

/** The `input` of a `LOGIN_REQUEST_TOOL` approval. */
export interface LoginRequestInput {
  /** The CLI to sign in, e.g. `gh`. */
  cli: string;
  /** The service's name for the title, e.g. `GitHub`. */
  service: string;
  reason: string;
  /** The Account line, e.g. "github.com, any account you choose". */
  account: string;
  /** The Access line (scopes), when the CLI has any. */
  access?: string | null;
  /** What the sign-in changes. Without a machine from daemons that send `machine_id`/`machine_name` ("`gh`, so your terminal
   *  uses it too"); older daemons wrote "`gh` for this Mac, …". Clients word the machine with `loginSignsIn`. */
  signs_in: string;
  /** The command the terminal path runs, e.g. `gh auth login`. */
  command: string;
  /** Row order of the ways offered: `browser` and `terminal`. */
  methods: string[];
  /** The agent supplied the command; the CLI is not in Koko's table. */
  custom?: boolean;
  /** A custom command's check. */
  verify?: string | null;
  /** The machine whose CLI is signed in (the daemon running the sign-in), when it is in a machine network. */
  machine_id?: MachineId | null;
  machine_name?: string | null;
}

/** The `input` of a `PROMPT_REQUEST_TOOL` approval. */
export interface PromptRequestInput {
  /** `sudo`, `ssh_passphrase`, `ssh_host_key`, `git_username`, `git_password`, `web_password`, `web_code` or `other`. The `web_`
   *  ones come from browser use: Koko types the answer into a page and the agent never sees it. */
  purpose: string;
  /** The prompt as the program printed it, or what the page calls the field. */
  prompt: string;
  /** Mask the field. */
  secret: boolean;
  /** Ask yes or no (an SSH host key). No default answer, `Return` stays inert. */
  confirm: boolean;
  /** The command that asked, from the parent processes. */
  command?: string | null;
  /** The harness's display name, e.g. `Claude Code`. */
  harness: string;
  /** For a page: exactly where the answer goes, with an unusual port. */
  host?: string | null;
  /** An SSH host key's type, e.g. `ED25519`. */
  key_type?: string | null;
  fingerprint?: string | null;
  /** The page around the field, when `host` is a frame of another site in it. */
  embedded_in?: string | null;
  /** The connection to `host`, a device on the local network, is not encrypted. */
  unencrypted?: boolean;
  /** Koko also presses Enter, so the answer signs in. */
  submits?: boolean;
  /** 1 on the first ask, 2 or more when the same command or page asked again (a wrong password). */
  attempt: number;
  /** Seconds the helper waits before it fails the command. */
  wait_seconds: number;
}

/** The `input` of a `PERMISSION_REQUEST_TOOL` approval. */
export interface PermissionRequestInput {
  /** `camera`, `microphone`, `screen_recording`, `accessibility`, `local_network`, `full_disk_access`, `notifications` or `location`. */
  pane: string;
  app: string;
  bundle_id?: string | null;
  app_path?: string | null;
  /** The name the System Settings list shows, read from the app bundle; null when it cannot be determined. */
  list_name?: string | null;
  /** The app's own icon as a small PNG data URI; null when it cannot be read. */
  app_icon?: string | null;
  /** Position in a two-grant flow: `step` of `steps`. */
  step?: number | null;
  steps?: number | null;
  reason: string;
  /** e.g. "Privacy & Security › Camera". */
  pane_label: string;
  /** The `x-apple.systempreferences:` link that opens the pane. */
  url: string;
  /** The user must add the app to a list (Full Disk Access, Accessibility). */
  needs_app_added: boolean;
  /** The app needs a relaunch once the permission is on. */
  relaunch: boolean;
  /** Koko can see the grant itself; otherwise the user confirms it. */
  detects: boolean;
}

/** `deadline` inside an `AskUserQuestion` approval's `input` (the daemon's `koko_ask_user` with a default and a wait). The daemon answers with `defaults` at `ends_at` unless paused (`requests.act` `pause` / `resume`) or held (`hold`); the answer then carries `auto: { at, waited_seconds }`. */
export interface QuestionDeadline {
  /** Question text → the option label chosen when the deadline fires. */
  defaults: Record<string, string>;
  seconds: number;
  started_at: DateTime;
  ends_at: DateTime;
}

export type RequestKind = "login" | "permission" | "question" | "terminal";
export type RequestPhase = "asking" | "waiting" | "paste_code" | "verifying" | "done" | "failed" | "not_granted" | "paused" | "held";

/** Live state of a request card; pushed as `requests.progress` and listed by the `requests.progress` method. Not persisted. */
export interface RequestProgress {
  approval_id: ApprovalId;
  thread_id: ThreadId;
  kind: RequestKind;
  phase: RequestPhase;
  /** `browser` or `terminal` for a login. */
  method?: string | null;
  /** A login's sign-in page, or a permission's System Settings link. */
  url?: string | null;
  user_code?: string | null;
  /** The terminal a sign-in or `koko_run_in_terminal` opened (open it as a tab). */
  terminal?: TerminalInfo | null;
  account?: string | null;
  error?: string | null;
  /** `error` as clients word it (`describeProblem`, subject `login_request`): headline, sentence, detail, Try again. */
  problem?: Problem | null;
  /** A login's page returns to this loopback port and path on the daemon's machine; a browser elsewhere can't reach it. The
   *  computer with the browser catches it (`requests.login.handoff`) or the user pastes the address (`requests.act` `callback`). */
  callback?: LoginHandoff | null;
  /** When the wait ends: a login's timeout or a question's deadline. */
  ends_at?: DateTime | null;
  /** Time left while a deadline is paused, in milliseconds. */
  remaining_ms?: number | null;
  updated_at: DateTime;
}
export const REQUESTS_PROGRESS_NOTIFICATION = "requests.progress";

/** Limits for questions that answer themselves after a deadline (`koko_ask_user`). */
export interface AskDeadlineSettings {
  enabled: boolean;
  /** The longest wait an agent can set, in seconds. */
  max_seconds: number;
}

/**
 * `tool_name` of the Coordinator's "Save this as the project brief?" card. `input` is a
 * `BriefProposalInput`; the answer is `{ decision: "submit", response: { text } }` with the
 * user's final wording (non-empty, at most `MAX_BRIEF_BYTES`) or a deny.
 */
export const COORDINATOR_BRIEF_TOOL = "koko_coordinator_brief";
/**
 * `tool_name` of the Coordinator's "Apply these Coordinator settings?" card. `input` is a
 * `SettingsProposalInput`; the answer is `{ decision: "submit", response: { accepted: [path, ...] } }`
 * (at least one path from `input.changes`) or a deny.
 */
export const COORDINATOR_SETTINGS_TOOL = "koko_coordinator_settings";
/**
 * `tool_name` of the Coordinator's "Apply N note changes?" card. `input` is a
 * `NoteChangesProposalInput`; the answer is `{ decision: "submit", response: { accepted: [path, ...] } }`
 * (at least one path from `input.changes`) or a deny.
 */
export const COORDINATOR_NOTES_TOOL = "koko_coordinator_notes";
/** `tool_name` of the Coordinator's git approvals (push, open a pull request, merge one). Answered allow once or deny. */
export const LEAD_GIT_TOOL = "koko_git";
/** Longest project brief, in bytes. */
export const MAX_BRIEF_BYTES = 16 * 1024;

/** The `input` of a `COORDINATOR_BRIEF_TOOL` approval. */
export interface BriefProposalInput {
  /** The proposed brief, markdown. */
  text: string;
  /** The project already has a brief that saving replaces. */
  replaces: boolean;
}

/** One proposed change in a `SettingsProposalInput`. */
export interface SettingChange {
  /** `lead_autonomy`, `lead_workspace`, `lead_push_without_asking`, `lead_max_children` or `role_defaults.<role>`; also the value `accepted` lists. */
  path: string;
  /** Short label for the row, e.g. `Autonomy`. */
  label: string;
  /** The effective value today: an enum's snake_case string, a `RoleDefault`, or `null` when none is set. */
  old: JsonValue;
  /** The proposed value, in the same shape. */
  new: JsonValue;
}

/** The `input` of a `COORDINATOR_SETTINGS_TOOL` approval. */
export interface SettingsProposalInput {
  /** Why the Coordinator proposes these, in its words. */
  reason: string;
  changes: SettingChange[];
}

/** What one row of a `NoteChangesProposalInput` does: add a dated claim, or add one and retire the line it replaces. */
export type NoteChangeOp = "append" | "supersede";

/** One proposed change in a `NoteChangesProposalInput`. */
export interface NoteChange {
  /** The row's id, numbered from 1; also the value `accepted` lists. */
  path: string;
  note_id: NoteId;
  note_title: string;
  op: NoteChangeOp;
  /** The markdown added to the note, a dated claim. */
  text: string;
  /** For `supersede`: the exact line, or part of it, that is retired (struck through). */
  supersedes?: string | null;
  /** Sets the note's category when it has none. */
  category?: NoteCategory | null;
}

/** The `input` of a `COORDINATOR_NOTES_TOOL` approval. */
export interface NoteChangesProposalInput {
  /** Why the Coordinator proposes these, in its words. */
  reason: string;
  changes: NoteChange[];
}

/** The `input` of a `LEAD_GIT_TOOL` approval. */
export type LeadGitCardInput =
  | { op: "push"; remote: string; branch: string; ahead: number }
  | { op: "open_pr"; remote: string; branch: string; ahead: number; title: string; body: string; base: string }
  | { op: "merge_pr"; number: number; title: string; checks: PrChecksSummary; method: "squash" | "merge" };

export type ApprovalDecision =
  | { decision: "submit"; response: unknown }
  | { decision: "allow_once" }
  | { decision: "allow_always" }
  | { decision: "deny"; reason?: string | null };

export interface ToolCall {
  id: string;
  name: string;
  input: JsonValue;
  parent_id?: string | null;
}

export type StopReason = "completed" | "interrupted" | "max_turns" | "error";

/** One content height measured at a frame width, in CSS pixels. */
export interface VisualHeight { width: number; height: number }
/** An MCP App (SEP-1865) an MCP tool call opened; its document is kept with the thread (`McpAppAttached`). */
export interface McpApp {
  id: Uuid;
  server: string;
  tool: string;
  resource_uri: string;
  csp?: McpAppCsp | null;
  permissions?: McpAppPermissions | null;
  prefers_border?: boolean | null;
}
export interface McpAppCsp {
  connect_domains?: string[];
  resource_domains?: string[];
  frame_domains?: string[];
  base_uri_domains?: string[];
}
export interface McpAppPermissions {
  camera?: boolean;
  microphone?: boolean;
  geolocation?: boolean;
  clipboard_write?: boolean;
}
export interface McpAppToolInfo {
  callable: boolean;
  read_only: boolean;
  title?: string | null;
  tool?: JsonValue | null;
}

export interface HtmlVisual {
  id: Uuid;
  title: string;
  /** Agent-requested height cap in CSS pixels. */
  height: number;
  /** Content heights measured at publish, ascending by width; absent when not measured. */
  heights?: VisualHeight[];
  /** Set when the agent waits for the reader's answer; the question is a `VISUAL_ANSWER_TOOL` card. */
  ask?: VisualAsk | null;
}
export interface VisualAsk { schema?: JsonValue | null }
export type VisualAnswerStatus = "answered" | "replied" | "skipped" | "cancelled" | "timed_out";
/** The receipt under an answered visual. */
export interface VisualAnswerRecord { status: VisualAnswerStatus; answer?: JsonValue | null; label?: string | null; at: DateTime }
/** `tool_name` of the daemon's card behind `koko_html_publish` with `await_answer`. `input` is a `VisualAnswerInput`; the answer is `{ decision: "submit", response: { answer, label } }`, `{ response: { reply } }` for a typed reply, or a deny to skip. */
export const VISUAL_ANSWER_TOOL = "koko_visual_answer";
export interface VisualAnswerInput { visual_id: Uuid; title: string; schema?: JsonValue | null }
/** One control in a visual's picture, in CSS pixels from the page's top-left. */
export interface VisualControl { x: number; y: number; w: number; h: number; r: number; role: string }
export interface HtmlSnapshotResult { key: string; width: number; height: number; scale: number; clamped?: boolean; clamp: number; controls: VisualControl[] }
/** A web page a command in the agent's session tried to open (`BROWSER`, `xdg-open`, `open`, … run `koko open-url`).
 *  It waits as a row in the thread on every client until someone opens it there (`openExternal`) or dismisses it;
 *  nothing opens it by itself. `callback` is set when the page returns to a loopback port on the agent's machine. */
export interface BrowserOpenRequest { id: Uuid; url: string; host: string; machine_id?: MachineId | null; machine_name?: string | null; opener?: string | null; callback?: LoginHandoff | null }
export type BrowserOpenOutcome = "opened" | "dismissed";
export interface BrowserOpenResolution { outcome: BrowserOpenOutcome; opened_on?: string | null; at: DateTime }
export type TranscriptEntry =
  | { role: "visual"; turn_id: TurnId; seq: EventSeq; at: DateTime; visual: HtmlVisual; answer?: VisualAnswerRecord | null }
  | { role: "browser_open"; turn_id: TurnId; seq: EventSeq; at: DateTime; request: BrowserOpenRequest; resolution?: BrowserOpenResolution | null }
  | { role: "image"; id: string; turn_id: TurnId; seq: number; at: string; origin: EventOrigin; source: string; media?: MediaRef | null }
  | {
      role: "user";
      id: MessageId;
      turn_id: TurnId;
      seq: EventSeq;
      message: UserMessage;
      at: DateTime;
      /** The interaction mode this turn ran in (#111); absent is `default`. */
      interaction_mode?: InteractionMode;
      /** Structured Pal mentions carried by this message when consulting Pals in a regular thread. */
      pal_mentions?: ThreadPalMention[];
    }
  | {
      role: "pal_consultation";
      id: string;
      source_message_id: MessageId;
      turn_id: TurnId;
      at: DateTime;
      seq: EventSeq;
      pal_id: PalId;
      pal_name: string;
      pal_avatar?: PalAvatar | null;
      pal_hue?: number | null;
      lane_thread_id: ThreadId;
      text: string;
      status: PalConsultationStatus;
      error?: string | null;
      duration_ms?: number | null;
      tools?: PalConsultationToolActivity[];
    }
  | {
      role: "assistant";
      id: MessageId;
      turn_id: TurnId;
      seq: EventSeq;
      origin: EventOrigin;
      /** Segment index within one `message_id`; the projection splits text at
       * each row-making event so post-tool prose is its own entry. 0 = only. */
      segment?: number;
      text: string;
      thinking?: string | null;
      /** The provider closed this segment's reasoning before the message completed. */
      thinking_complete?: boolean;
      at: DateTime;
      complete: boolean;
    }
  | {
      role: "tool_call";
      turn_id: TurnId;
      seq: EventSeq;
      origin: EventOrigin;
      call: ToolCall;
      output?: JsonValue;
      /** Settled result exists in the event log but was not inlined here. */
      output_omitted?: boolean;
      /** Settled output deltas exist in the event log but were not inlined here. */
      stream_omitted?: boolean;
      is_error: boolean;
      /** The call never returned a result, so whether it ran is unknown. */
      result_unknown?: boolean;
      complete: boolean;
      at: DateTime;
      /** The MCP App this call opened; older daemons never send it. */
      mcp_app?: McpApp | null;
    }
  | {
      role: "approval";
      turn_id: TurnId;
      seq: EventSeq;
      approval: ApprovalRequest;
      decision?: ApprovalDecision | null;
      /** Allowed by Full access without asking the user. */
      auto?: boolean;
      /** The delegating agent that answered for the user. */
      answered_by?: RequestAnswerer | null;
    }
  | {
      role: "turn_summary";
      turn_id: TurnId;
      seq: EventSeq;
      stop_reason: StopReason;
      usage: Usage;
      cost_usd?: number | null;
      duration_ms: number;
      terminal_message_id?: MessageId | null;
      at: DateTime;
      error?: string | null;
      /** What `error` means, when Koko could tell. */
      problem?: Problem | null;
      /** The figures are what a failed attempt reported, so they may be incomplete. */
      partial?: boolean;
    }
  | {
      role: "runtime_task";
      turn_id: TurnId;
      seq: EventSeq;
      task: RuntimeTask;
      at: DateTime;
    }
  | {
      role: "notice";
      turn_id: TurnId;
      seq: EventSeq;
      level: NoticeLevel;
      text: string;
      at: DateTime;
      /** What the provider notice carried (a fork notice names its machine and thread). */
      data?: JsonValue | null;
      /** What an error notice means, when Koko could tell. */
      problem?: Problem | null;
    }
  | {
      role: "reverted";
      turn_id: TurnId;
      seq: EventSeq;
      commit: string;
      /** False for a conversation-only rewind (files kept). Absent on entries from before the choice existed. */
      files_restored?: boolean;
      conversation?: RewindConversation;
      /** Turns this rewind removed. Absent on entries from older rewinds. */
      removed_turn_ids?: TurnId[];
      at: DateTime;
    }
  | {
      /** This thread forked from another thread after `source_turn_id`: history above is copied, below is the fork's own. */
      role: "forked";
      turn_id: TurnId;
      seq: EventSeq;
      source_thread_id: ThreadId;
      source_turn_id: TurnId;
      source_title: string;
      conversation: ForkConversation;
      environment: ForkEnvironment;
      at: DateTime;
    }
  | {
      /** A pull request this turn created or pushed to. */
      role: "pull_request_linked";
      turn_id: TurnId;
      seq: EventSeq;
      link: PullRequestLink;
      at: DateTime;
    }
  | {
      /** Deselected repositories of a group worktree thread changed outside its worktree during this turn. */
      role: "outside_repo_changed";
      turn_id: TurnId;
      seq: EventSeq;
      repos: OutsideRepoChange[];
      at: DateTime;
    }
  | {
      /** This turn's tool records show edits outside the thread's folder; the turn diff cannot show them. */
      role: "outside_edits_detected";
      turn_id: TurnId;
      seq: EventSeq;
      edits: OutsideEdits;
      at: DateTime;
    }
  | {
      /** A Coordinator context refresh: pending while the handoff is written, then its outcome. */
      role: "rotation";
      /** The turn the refresh followed (nil before the first turn). */
      turn_id: TurnId;
      seq: EventSeq;
      rotation_id: string;
      reason: RotationReason;
      pending: boolean;
      used_tokens: number;
      window_tokens?: number | null;
      handoff?: string | null;
      handoff_status?: HandoffStatus | null;
      /** The user edited the handoff after the refresh. */
      edited?: boolean;
      carried?: RotationCarried | null;
      from?: HarnessRef | null;
      to?: HarnessRef | null;
      at: DateTime;
    }
  | {
      /** `/clear`: a fresh provider session began after this turn. */
      role: "session_cleared";
      turn_id: TurnId;
      seq: EventSeq;
      at: DateTime;
    }
  | {
      /** The model or effort changed before the next turn, on the same account. */
      role: "settings_changed";
      turn_id: TurnId;
      seq: EventSeq;
      provider: ProviderInstance;
      model?: string | null;
      effort?: string | null;
      previous_model?: string | null;
      previous_effort?: string | null;
      at: DateTime;
    }
  | {
      /** The permission mode or branch changed before the next turn; each pair only when that part changed. */
      role: "context_changed";
      turn_id: TurnId;
      seq: EventSeq;
      permission_mode?: PermissionMode | null;
      previous_permission_mode?: PermissionMode | null;
      branch?: string | null;
      previous_branch?: string | null;
      at: DateTime;
    }
  | {
      /** A held send's agent finished updating before the next turn. */
      role: "agent_updated";
      turn_id: TurnId;
      seq: EventSeq;
      provider: ProviderKind;
      at: DateTime;
    }
  | {
      /** What a thread moved here with "Continue on…" said and did on its first machine. */
      role: "history";
      turn_id: TurnId;
      seq: EventSeq;
      from_machine: MachineId;
      from_machine_name: string;
      from_thread: ThreadId;
      from_title: string;
      items: HistoryItem[];
      /** Older items left out to fit the size cap. */
      omitted?: number;
      at: DateTime;
    };

export type HistoryRole = "user" | "assistant" | "tool" | "notice";
/** One entry of the conversation a moved thread brings along. */
export interface HistoryItem {
  role: HistoryRole;
  text: string;
  at?: DateTime | null;
  /** The tool's name, for `tool` items. */
  tool?: string | null;
}

export interface Checkpoint {
  thread_id: ThreadId;
  turn_id: TurnId;
  before: string;
  after?: string | null;
  provider_turn_id?: string | null;
  provider_turn_end?: string | null;
  created_at: DateTime;
  /** Group threads: one entry per included member. `before`/`after` above are the primary's. */
  repos?: RepoCheckpoint[];
  /** A member could not be snapshotted; rewinding to this turn is refused. */
  incomplete?: boolean;
}

export interface RepoCheckpoint {
  repo: string;
  before: string;
  after?: string | null;
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type_changed"
  | "unknown";

export interface FileChange {
  path: string;
  old_path?: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** Group threads: the member this file belongs to. `path` stays relative to the thread cwd (`api/src/x.rs`). */
  repo?: string | null;
  /** A generated file (lockfile or generated-code header): listed last and started collapsed. Absent from older daemons; clients then derive it (`generatedFiles.ts`). */
  generated?: boolean;
}

export interface Diff {
  from: string;
  to: string;
  files: FileChange[];
  patch: string;
  patch_truncated?: boolean;
  /** Group threads: per-member totals in project order, including included members with no changes. */
  repos?: RepoDiff[];
  /** Branch source only: the base branch the merge-base was taken against. */
  base?: string | null;
  /** Branch state of the worktree this diff was read from, taken from git at diff time. Group threads report it per member in `repos` instead. */
  head?: WorktreeHead | null;
}

/** The branch state of a worktree, read from git at diff time rather than from Koko's stored thread state. */
export interface WorktreeHead {
  /** Branch checked out in the worktree. Absent when HEAD is detached. */
  branch?: string | null;
  /** Commit HEAD points at when detached. Absent on a branch. */
  detached_commit?: string | null;
  /** Branch Koko recorded for the thread (or group member), when it recorded one. */
  expected_branch?: string | null;
  /** The checked-out state is not `expected_branch`: another branch, or detached. */
  branch_mismatch?: boolean;
  /** Plain-language mismatch note, present only on mismatch. */
  note?: string | null;
}

export interface RepoDiff {
  repo: string;
  from: string;
  to: string;
  files: number;
  additions: number;
  deletions: number;
  /** Branch state of this member's worktree at diff time. */
  head?: WorktreeHead | null;
}

/** A deselected member whose original checkout changed during a turn of a group worktree thread. */
export interface OutsideRepoChange {
  repo: string;
  name: string;
  /** Absolute path of the original checkout. */
  source_path: string;
  dirty_files: number;
  /** HEAD moved during the turn (a commit, checkout or reset). */
  head_moved?: boolean;
}

/** Files a turn's tool records show it edited outside the thread's folder (`outside_edits_detected`). Detected only: shell writes are not tracked. */
export interface OutsideEdits {
  /** Distinct edited paths outside the thread's folder. */
  files: number;
  /** The folders those paths sit in, first seen first, capped. Absent when none could be named. */
  folders?: string[];
  /** More folders than `folders` lists. */
  more_folders?: boolean;
}

/** A GitHub pull request a turn created or pushed to (`pull_request_linked`). */
export interface PullRequestLink {
  owner: string;
  repo: string;
  number: number;
  /** `https://github.com/<owner>/<repo>/pull/<number>`. */
  url: string;
  reason: PullRequestLinkReason;
}

/** `created`: `gh pr create` printed it, or Create pull request opened it. `pushed`: the turn pushed to its branch. */
export type PullRequestLinkReason = "created" | "pushed";

// ---- events ----

export type NoticeLevel = "info" | "warning" | "error";

/** Why the daemon closed an agent process; the next message resumes the conversation. */
export type SessionReleaseReason = "manual" | "idle" | "capacity" | "update" | "power";

/** How a send's wait for its agent's update ended. */
export type AgentUpdateWaitOutcome = "succeeded" | "failed" | "timed_out" | "cancelled" | "deferred";

export interface RecoveredAssistantBlock {
  message_id: MessageId;
  content_index: number;
  text: string;
  thinking: string | null;
  before_tool_call_id: string | null;
  seq: EventSeq;
  at: DateTime;
}

export type EventPayload =
  | { kind: "assistant_message_blocks_recovered"; message_id: MessageId; session_id: string; native_entry_id: string; blocks: RecoveredAssistantBlock[]; terminal_message_id: MessageId }
  | { kind: "html_published"; visual: HtmlVisual }
  | { kind: "browser_open_requested"; request: BrowserOpenRequest }
  | { kind: "browser_open_resolved"; request_id: Uuid; resolution: BrowserOpenResolution }
  | { kind: "visual_answered"; visual_id: Uuid; status: VisualAnswerStatus; answer?: JsonValue | null; label?: string | null; message_id?: MessageId | null; message?: UserMessage | null }
  | { kind: "async_questions_requested"; request: AsyncQuestionRequest }
  | { kind: "async_questions_answered"; request_id: string; answers: string[]; message_id: MessageId; message: UserMessage }
  | { kind: "thread_created"; thread: Thread }
  | { kind: "thread_updated"; thread: Thread }
  | { kind: "thread_archived" }
  | { kind: "worktree_cleaned"; branch: string; recovery_commit: string }
  | { kind: "worktree_restored"; branch: string }
  | { kind: "message_queued"; message: QueuedMessage }
  | { kind: "message_removed"; message_id: MessageId }
  | { kind: "message_queue_updated"; message: QueuedMessage }
  /** A queued follow-up moved one position, past the neighbor it crossed; the two rows swap places. */
  | { kind: "message_queue_moved"; message_id: MessageId; anchor_id: MessageId }
  /** A queued follow-up merged into the one directly before it; `message` is the merged follow-up at the first row's place. */
  | { kind: "message_queue_merged"; message: QueuedMessage; merged_id: MessageId }
  /** A message was pinned or unpinned; `pin` carries the full record when pinning. */
  | { kind: "message_pin_updated"; message_id: MessageId; pinned: boolean; pin?: MessagePin }
  | { kind: "subagent_message_updated"; message: SubagentMessage }
  | { kind: "message_steered"; message_id: MessageId; message: UserMessage }
  | { kind: "thread_notes_updated"; notes: ThreadNotes }
  /** The persistent goal changed; absent `goal` means cleared. Thread state, never a transcript row. */
  | { kind: "thread_goal_updated"; goal?: ThreadGoal | null }
  | { kind: "thread_message_held"; message: ThreadMessageRecord }
  /** A thread message changed state after it was created. Sent on the sender's thread and the recipient's. */
  | { kind: "thread_message_updated"; message: ThreadMessageRecord }
  | { kind: "thread_message_resolved"; message_id: MessageId; resolution: HeldResolution }
  | { kind: "turn_started"; message_id: MessageId; message: UserMessage; interaction_mode?: InteractionMode }
  | { kind: "pal_mention_sent"; message_id: MessageId; message: UserMessage; pal_mentions?: ThreadPalMention[]; reply_to_consultation_id?: string | null }
  | { kind: "pal_consultation_started"; consultation_id: string; source_message_id: MessageId; pal_id: PalId; pal_name: string; pal_avatar?: PalAvatar | null; pal_hue?: number | null; lane_thread_id: ThreadId; lane_turn_id?: TurnId | null }
  | { kind: "pal_consultation_delta"; consultation_id: string; pal_id: PalId; text_delta?: string | null; tool_activity?: PalConsultationToolActivity | null }
  | { kind: "pal_consultation_completed"; consultation_id: string; pal_id: PalId; status: PalConsultationStatus; text: string; error?: string | null; duration_ms?: number | null; tools?: PalConsultationToolActivity[] }
  | { kind: "interaction_mode_changed"; mode: InteractionMode; reason: InteractionModeChangeReason }
  | { kind: "turn_resumed" }
  | { kind: "session_transitioned"; from: ProviderInstance; to: ProviderInstance; native_resume: boolean; text: string; handoff_summary?: string | null; handoff_source?: HandoffSource | null; carried_facts?: string | null }
  /** `/clear` (`threads.session.clear`): the next turn starts a fresh provider session. Daemons with `session.clear.v1`. */
  | { kind: "session_cleared"; previous_session_id?: string | null; provider: ProviderInstance }
  /** The model or effort changed since the previous turn on the same account; emitted before the turn that uses it. */
  | { kind: "turn_settings_changed"; provider: ProviderInstance; model?: string | null; effort?: string | null; previous_model?: string | null; previous_effort?: string | null }
  /** The permission mode or branch changed since the previous turn; emitted before the turn that runs under it. Each pair only when that part changed. */
  | { kind: "turn_context_changed"; permission_mode?: PermissionMode | null; previous_permission_mode?: PermissionMode | null; branch?: string | null; previous_branch?: string | null }

  /** The user moved the thread to another account (at a limit, or because its account is not on the machine). `text` is a ready sentence. */
  | { kind: "account_switched"; from: ProviderInstance; to: ProviderInstance; reason: AccountSwitchReason; text: string }
  /** The thread's account is out: it continues on that account at `until`. `threads.interrupt` cancels the wait. */
  | { kind: "account_wait"; until: DateTime; account?: ProviderInstance | null; text: string }
  /** The wait ended: the limit reset and the thread is continuing (`cancelled: false`), or the wait was cancelled. */
  | { kind: "account_wait_ended"; account?: ProviderInstance | null; cancelled: boolean; text: string }
  /** A direct send is held while its agent updates; show that message as waiting. Not a transcript row. */
  | { kind: "send_waiting_for_agent_update"; message_id: MessageId; provider: ProviderKind; text: string }
  /** The wait ended on every exit; `failed`/`timed_out` refuse the send retryably under the same id. */
  | { kind: "send_agent_update_wait_ended"; message_id: MessageId; provider: ProviderKind; outcome: AgentUpdateWaitOutcome; text: string }
  | { kind: "provider_session_bound"; session_id: string; model: string | null }
  | { kind: "provider_session_released"; reason: SessionReleaseReason }
  /** `source` is empty when `media` holds the image (0.24+). */
  | { kind: "image_received"; id: string; origin: EventOrigin; source: string; media?: MediaRef | null }
  | {
      kind: "assistant_text_delta";
      message_id: MessageId;
      origin: EventOrigin;
      delta: string;
    }
  | {
      kind: "assistant_thinking_delta";
      message_id: MessageId;
      origin: EventOrigin;
      delta: string;
    }
  | { kind: "assistant_thinking_completed"; message_id: MessageId; origin: EventOrigin }
  | {
      kind: "assistant_message_completed";
      message_id: MessageId;
      origin: EventOrigin;
      text: string;
      thinking: string | null;
    }
  | { kind: "mcp_app_attached"; tool_call_id: string; app: McpApp }
  | { kind: "tool_call_started"; call: ToolCall; origin: EventOrigin }
  | { kind: "tool_call_output_delta"; tool_call_id: string; delta: string }
  | {
      kind: "tool_call_completed";
      tool_call_id: string;
      output: JsonValue;
      /** Set when an opted-in event subscription defers a large result. */
      output_omitted?: boolean;
      /** This daemon can reconstruct the exact persisted output-delta stream. */
      stream_recoverable?: boolean;
      is_error: boolean;
      /** No result was recorded: the agent exited before the tool returned. */
      result_unknown?: boolean;
    }
  | { kind: "runtime_task_started"; task: RuntimeTask }
  | { kind: "runtime_task_updated"; task: RuntimeTask }
  | { kind: "runtime_task_completed"; task: RuntimeTask }
  | { kind: "user_input_requested"; approval: ApprovalRequest }
  | { kind: "approval_requested"; approval: ApprovalRequest }
  | {
      kind: "approval_resolved";
      approval_id: ApprovalId;
      decision: ApprovalDecision;
      /** The delegating agent that answered for the user; absent when the user did. */
      answered_by?: RequestAnswerer | null;
    }
  /** A harness permission request Koko allowed because the thread is in Full access. */
  | { kind: "approval_auto_allowed"; approval: ApprovalRequest }
  | {
      kind: "turn_completed";
      stop_reason: StopReason;
      usage: Usage;
      cost_usd: number | null;
      duration_ms: number;
      terminal_message_id?: MessageId | null;
      /** A scheduled check that succeeded with no reply and settled quietly: no done marker, no completion notification. */
      quiet?: boolean;
    }
  | { kind: "session_imported"; provider: ProviderKind; session_id: string }
  | { kind: "provider_commands_updated"; commands: ProviderCommand[] }
  | { kind: "provider_usage_updated"; usage: ProviderUsage }
  /** Koko started this turn's compaction because the thread sat idle above 200K tokens and its cache was about to expire. */
  | { kind: "idle_compaction_started"; context_tokens: number; cache_expires_at: DateTime; cache_ttl_seconds?: number | null }
  /** Labs: the thread moved onto a copy compacted in the background. `tail_turns` exchanges after the copy was made rode along as text. */
  | {
      kind: "background_compaction_switched"
      provider: ProviderInstance
      previous_session_id: string
      session_id: string
      context_tokens_before: number
      context_tokens_after?: number | null
      tail_turns: number
      cost_usd?: number | null
    }
  /** Labs: a copy compacted in the background was thrown away; the thread kept its own session. */
  | { kind: "background_compaction_discarded"; reason: BackgroundCompactionDiscard; context_tokens_before: number; cost_usd?: number | null }
  /** `problem` says what the failure means (signed out, rate limited, offline, ...) when Koko could tell; events from before it existed have none. `usage`/`cost_usd` are what the failed attempt reported spending, absent when it reported nothing; the figures are partial. */
  | { kind: "turn_failed"; error: string; problem?: Problem | null; usage?: Usage | null; cost_usd?: number | null }
  | {
      kind: "provider_notice";
      level: NoticeLevel;
      text: string;
      data: JsonValue | null;
      problem?: Problem | null;
    }
  | { kind: "checkpoint_updated"; checkpoint: Checkpoint }
  | {
      kind: "workspace_reverted";
      to_turn_id: TurnId;
      commit: string;
      files_restored?: boolean;
      conversation?: RewindConversation;
      /** Every turn the rewind removed, recorded with the rewind itself. Absent on older rewinds. */
      removed_turn_ids?: TurnId[];
    }
  /** This thread was forked from another thread after `source_turn_id`; earlier history is copied, later turns are the fork's own. */
  | {
      kind: "thread_forked";
      source_thread_id: ThreadId;
      source_turn_id: TurnId;
      source_title: string;
      conversation: ForkConversation;
      environment: ForkEnvironment;
    }
  /** After a turn of a group worktree thread: deselected members' checkouts changed. Never reverted. */
  | { kind: "outside_repo_changed"; repos: OutsideRepoChange[] }
  /** After a turn settles: its tool records show edits outside the thread's folder. Once per settle. */
  | { kind: "outside_edits_detected"; edits: OutsideEdits }
  /** After a turn: it created or pushed to this pull request. Once per pull request per turn. */
  | { kind: "pull_request_linked"; link: PullRequestLink }
  /** A Coordinator context refresh began; sends queue until `context_rotated`. */
  | { kind: "context_rotation_started"; rotation_id: string; reason: RotationReason; used_tokens: number; window_tokens?: number | null }
  | {
      kind: "context_rotated";
      rotation_id: string;
      reason: RotationReason;
      handoff?: string | null;
      handoff_status: HandoffStatus;
      carried: RotationCarried;
      from: HarnessRef;
      to: HarnessRef;
      /** The refresh failed before the old session was released: it carries on with its context. */
      session_kept?: boolean;
    }
  | { kind: "handoff_edited"; rotation_id: string; text: string }
  | { kind: "history_imported"; from_machine: MachineId; from_machine_name: string; from_thread: ThreadId; from_title: string; items: HistoryItem[]; omitted?: number };

export interface SavedSession {
  provider: ProviderKind;
  id: string;
  title: string;
  cwd: string;
  updated_at: string;
  model?: string | null;
  thread_id?: ThreadId | null;
}
export interface SessionsListResult {
  sessions: SavedSession[];
  next_cursor: string | null;
}

// ---- first run: find and import past chats ----

/** Pushed as a scan finds more; each carries the whole scan (`SessionsScanChanged`). */
export const SESSIONS_SCAN_CHANGED_NOTIFICATION = "sessions.scan.changed";
/** Pushed while an import job works, one per project step (`SessionsImportProgress`). */
export const SESSIONS_IMPORT_PROGRESS_NOTIFICATION = "sessions.import.progress";
/** Pushed once when an import job ends (`SessionsImportFinished`). */
export const SESSIONS_IMPORT_FINISHED_NOTIFICATION = "sessions.import.finished";

export type SessionsJobState = "running" | "done" | "canceled";
/** `unavailable`: not installed. `failed`: reading failed or timed out; the scan goes on without it. */
export type ScanProviderState = "pending" | "scanning" | "done" | "unavailable" | "failed";

export interface ScanProviderStatus {
  provider: ProviderKind;
  /** `default` or the name of a Koko account. */
  instance: string;
  state: ScanProviderState;
  /** Sessions found so far (all folders). */
  sessions: number;
  error?: string | null;
}
export interface ScannedProviderCount {
  provider: ProviderKind;
  sessions: number;
  /** Of those, already imported into Koko. */
  imported: number;
}
/** Saved sessions grouped by repository; sessions in subfolders and linked worktrees join the root. */
export interface ScannedProject {
  root: string;
  name: string;
  is_git: boolean;
  git_remote?: string | null;
  /** The Koko project at `root`, if one exists. */
  project_id?: ProjectId | null;
  providers: ScannedProviderCount[];
  session_count: number;
  imported_count: number;
  /** Sessions active in the last 30 days. */
  recent_count: number;
  last_activity: string;
  folder_missing: boolean;
  /** A git repository with at least three sessions active in the last 30 days. */
  suggested: boolean;
}
export interface SessionsScan {
  scan_id: string;
  state: SessionsJobState;
  started_at: string;
  finished_at?: string | null;
  providers: ScanProviderStatus[];
  /** Newest activity first. */
  projects: ScannedProject[];
  sessions_found: number;
  /** Sessions that record no working folder; they cannot be imported. */
  sessions_without_folder: number;
}
export interface SessionsScanChanged {
  scan: SessionsScan;
}

export interface SessionsImportRoot {
  root: string;
  /** Import into this project instead of creating or finding one for `root`. */
  project_id?: ProjectId | null;
  /** Only these harnesses; omitted imports all. */
  providers?: ProviderKind[] | null;
  /** The most recent N sessions under the root. Omitted means 50; `null` means all. */
  limit?: number | null;
}
export type ImportProjectState = "queued" | "running" | "done" | "failed";
export type SessionSkipReason = "in_use" | "too_large" | "folder_missing" | "read_failed" | "harness_unavailable";
export interface SessionSkip {
  provider: ProviderKind;
  session_id: string;
  title: string;
  reason: SessionSkipReason;
  /** One sentence saying what happened and what to do. */
  detail: string;
}
export interface SessionsImportProject {
  root: string;
  state: ImportProjectState;
  project_id?: ProjectId | null;
  total: number;
  /** Imported, already imported or skipped. */
  done: number;
  imported: number;
  already_imported: number;
  skipped_count: number;
  /** The newest 200 skips; `skipped_count` is exact. */
  skipped: SessionSkip[];
  imported_thread_ids: ThreadId[];
  error?: string | null;
}
export interface SessionsImportJob {
  job_id: string;
  state: SessionsJobState;
  started_at: string;
  finished_at?: string | null;
  projects: SessionsImportProject[];
  imported: number;
  already_imported: number;
  skipped_count: number;
}
/** Counts so far for one project plus what is new since that project's previous notification. */
export interface SessionsImportProgress {
  job_id: string;
  root: string;
  state: ImportProjectState;
  project_id?: ProjectId | null;
  total: number;
  done: number;
  imported: number;
  already_imported: number;
  skipped_count: number;
  new_thread_ids: ThreadId[];
  new_skipped: SessionSkip[];
  error?: string | null;
}
export interface SessionsImportFinished {
  job: SessionsImportJob;
}

export type EventKind = EventPayload["kind"];

/** `EventPayload` is `#[serde(flatten)]`ed into the event. */
export type ThreadEvent = {
  seq: EventSeq;
  thread_id: ThreadId;
  turn_id?: TurnId | null;
  at: DateTime;
} & EventPayload;

/** Params of the `event` notification. */
export interface EventNotification {
  subscription_id: SubscriptionId;
  event: ThreadEvent;
  /**
   * Other subscriptions on this socket that receive this same event. Sent only by a daemon that grouped
   * opted-in live `tool_call_output_delta` notifications; older daemons omit it.
   */
  additional_subscription_ids?: SubscriptionId[];
}

/** Params of the `events.lagged` notification. */
export interface EventsLaggedNotification {
  dropped: number;
  /**
   * The one subscription that missed a stream chunk because this socket's queue was full (#860); it gets no more
   * live events until it resubscribes from its cursor. Absent: every subscription on the socket fell behind.
   */
  subscription_id?: SubscriptionId;
}

// ---- methods ----

export type Empty = Record<string, never>;

export interface DaemonInfo {
  version: string;
  protocol_version: number;
  environment_id: string;
  hostname: string;
  os: string;
  arch: string;
  data_dir: string;
  scopes: Scope[];
  started_at: DateTime;
  /** This machine's id on the network, equal to `environment_id`. Absent from a daemon older than the network. */
  machine_id?: string;
  /** Version of the daemon-to-daemon protocol; absent or 0 from a daemon older than the network. */
  network_protocol?: number;
  /** Feature names this daemon supports, such as `network.v1`. See `NETWORK_FEATURES`. */
  features?: string[];
}

// ---- storage (#298) ----

/** What this machine's Koko data takes on disk (`storage.stats`). */
export interface StorageStats {
  database_bytes: number;
  /** Images and files in `assets/`. */
  files_bytes: number;
  /** Unused space inside the database that "Reclaim space" frees. */
  reclaimable_bytes: number;
  /** Uploaded attachments nothing references any more: bytes reclaiming frees. Absent from older daemons. */
  reclaimable_files_bytes?: number;
  compacted_bytes: number;
  /** Free space compacting needs: about twice the compacted size. */
  needed_disk_bytes: number;
  /** Absent when the daemon cannot tell. */
  free_disk_bytes?: number | null;
  /** Terminal scrollback retained in daemon memory. Absent when zero. */
  terminal_scrollback_bytes?: number;
  media_rewrite: StorageMediaRewrite;
  reclaim: StorageReclaimStatus;
}

/** Moving images of existing threads out of the database, in the background. `total` is 0 while counting. */
export interface StorageMediaRewrite {
  processed: number;
  total: number;
  done: boolean;
}

/** Where compacting stands; also the params of `storage.reclaim.progress`. */
export type StorageReclaimStatus =
  | { state: "idle" }
  | { state: "running"; written_bytes?: number | null; total_bytes: number; finishing?: boolean }
  | { state: "done"; freed_bytes: number }
  | { state: "failed"; message: string };

export const STORAGE_RECLAIM_PROGRESS_NOTIFICATION = "storage.reclaim.progress";

/** Daemons listing this answer `storage.worktrees` and `storage.worktrees.free` (#1071). */
export const STORAGE_WORKTREES_FEATURE = "storage.worktrees.v1";

/** Whether bulk free-up may remove a worktree, and if not, why. */
export type WorktreeHealth = "safe" | "in_use" | "dirty" | "unmerged" | "ignored_files" | "new" | "missing" | "blocked";

export interface WorktreeThreadRef {
  thread_id: string;
  title: string;
  archived?: boolean;
}

/** A Koko-managed thread worktree, as Storage lists it. */
export interface StorageWorktree {
  path: string;
  project_id: string;
  project_name: string;
  branch: string;
  health: WorktreeHealth;
  /** What keeps it from being safe. Empty when safe. */
  reasons?: string[];
  threads: WorktreeThreadRef[];
  /** From the last measurement, when there is one. */
  estimated_bytes?: number | null;
  build_output_bytes?: number | null;
  created_at: string;
}

export interface StorageWorktreesResult {
  worktrees: StorageWorktree[];
}

export interface StorageWorktreesFreeResult {
  removed: { path: string; estimated_bytes?: number | null }[];
  kept?: { path: string; health: WorktreeHealth; reason: string }[];
}

/** One provider event type Koko does not map, captured as bounded, redacted diagnostics on the daemon's machine only. */
export interface UnrecognizedEventEntry {
  /** The harness kind, as `ProviderKind` spells it. */
  harness: string;
  /** The native frame, notification or event type name. */
  native_type: string;
  count: number;
  /** Unix seconds. */
  first_seen: number;
  /** Unix seconds. */
  last_seen: number;
  /** At most a few redacted, size-capped structural previews. */
  samples?: unknown[];
}

export type ProviderPumpState = "starting" | "healthy" | "degraded" | "recovering";

/** Health of one live provider session's event pump: evidence about Koko's event path, not provider availability. */
export interface ProviderPumpHealth {
  thread_id: ThreadId;
  thread_title?: string | null;
  state: ProviderPumpState;
  consecutive_failures: number;
  accepted: number;
  /** Events that failed after write retries and were set aside. */
  quarantined: number;
  /** Quarantined events not yet cleared by a clean pass. Older daemons leave it out. */
  unrecovered_quarantined?: number;
  /** Bounded-ingress admission counters. Zero without such a queue, absent from older daemons. */
  ingress_queued?: number;
  ingress_queued_bytes?: number;
  ingress_accepted?: number;
  ingress_coalesced?: number;
  ingress_dropped?: number;
  ingress_evicted?: number;
  ingress_terminal_overflow?: number;
  last_event_at?: DateTime | null;
  last_error_at?: DateTime | null;
  last_error?: string | null;
  last_quarantined_id?: string | null;
  last_quarantined_at?: DateTime | null;
}

export interface UnrecognizedEvents {
  entries?: UnrecognizedEventEntry[];
  /** Live provider event pumps, worst first. Absent from older daemons. */
  pumps?: ProviderPumpHealth[];
}

/** What the daemon is holding open right now. */
export interface DaemonActivity {
  connections: number;
  live_sessions: number;
  idle_sessions: number;
  running_threads: number;
  terminals: number;
  queued_messages: number;
  /** Sign-ins in progress that aren't terminals, or signed in and waiting to be saved (0.27.2; older daemons leave it out). */
  sign_ins?: number;
  idle_since?: DateTime | null;
  idle_exit_at?: DateTime | null;
  /** Absent when the daemon cannot tell. */
  on_battery?: boolean | null;
  /** The keep-awake hold right now. Absent on older daemons. */
  keep_awake?: KeepAwakeStatus;
}

/** One category of in-flight work that can hold a restart or update back. */
export type DaemonDrainCategory = "turns" | "queue_writes" | "interactions" | "scheduler" | "terminals" | "background" | "remote";

/** How much of one category is still in flight; absent count means unknown, never zero. */
export interface DaemonDrainBlocker {
  category: DaemonDrainCategory;
  count?: number | null;
  detail: string;
  devices?: string[];
}

export interface DaemonDrainParams {
  timeout_ms?: number | null;
  reason?: string | null;
}

/** Exactly one of settled, deferred, and cancelled holds. */
export interface DaemonDrainReport {
  epoch: number;
  settled: boolean;
  deferred: boolean;
  cancelled: boolean;
  blockers: DaemonDrainBlocker[];
}

/** Whether the daemon is holding the host awake for running agent work. */
export type KeepAwakeStatus = "released" | "held" | "unsupported";

export interface ProvidersListResult {
  checked_at?: string | null;
  coordinator_mcp_servers?: Partial<Record<ProviderKind, string[]>>;
  providers: ProviderStatus[];
  refreshing?: boolean;
}

export interface ProjectsListResult {
  projects: Project[];
}

export const PROJECTS_CHANGED_NOTIFICATION = "projects.changed";

/** Sent after a project is added, updated or removed by any client or the daemon. */
export interface ProjectsChangedNotification {
  /** Every project after the change, in `projects.list` order. */
  projects: Project[];
}

export interface ProjectsAddParams {
  path: string;
  name?: string;
  /** The space for a new project; the default space when absent. An existing path is returned unchanged. */
  space_id?: SpaceId;
  /** `group` adds a group project; `members` is then required. */
  kind?: ProjectKind;
  /** Member paths relative to `path` (or absolute inside it). At least 2, where "." counts as one. */
  members?: string[];
}

export interface ProjectsUpdateParams {
  project_id: ProjectId;
  name?: string;
  /** `null` clears the override. */
  worktrees_default?: boolean | null;
  /** 2–5 letters A-Z (uppercased), unique across projects, "TSK" reserved. Existing task keys keep their old prefix. Absent or null leaves it as it is. */
  task_prefix?: string | null;
  /** Give every new thread in the project the brief and a notes index. Absent leaves the switch as it is. */
  brief_in_all_threads?: boolean;
  /**
   * Replaces the project's Coordinator overrides. Absent leaves them as they are; `null`
   * removes every override; an object sets exactly the fields it holds (a field left out
   * falls back to the global setting). Send the whole object each time.
   */
  coordinator?: CoordinatorOverrides | null;
  /** Moves the project to this space. */
  space_id?: SpaceId;
  /** Group projects only: replaces the member list (same rules as add). Existing threads keep theirs. */
  members?: string[];
  /** Group projects only: replaces the entries copied into new worktree containers. */
  worktree_copy?: string[];
  /** Seeds new worktrees with installed dependencies whose lockfiles match; false opts out. */
  worktree_seed?: boolean;
  /** Hides (true) or brings back (false) the "Add shared instructions" offer. */
  instructions_offer_dismissed?: boolean;
}

export interface ProjectsRemoveParams {
  project_id: ProjectId;
}

// ---- group projects ----

/** A git repository found inside a folder, offered as a group member. */
export interface RepoCandidate {
  /** Relative to the scanned folder; "." for the folder itself. */
  path: string;
  name: string;
  /** Current branch, or the short SHA when detached. */
  branch?: string | null;
  detached?: boolean;
  /** A submodule of this candidate path: listed, not selectable. */
  submodule_of?: string | null;
  /** Already a single project (informational; both may exist). */
  project_id?: ProjectId | null;
  /** Came from "Add folder…" rather than the scan. */
  added?: boolean;
}

/** A folder that can't be a member, or a repository an operation skipped, with a user-facing sentence. */
export interface RejectedFolder {
  path: string;
  reason: string;
}

export interface ProjectsScanReposParams {
  /** Absolute folder on the daemon host (`~` expanded). */
  path: string;
  /** Folders picked with "Add folder…" (absolute or relative to `path`). */
  include?: string[];
  /** Folder levels below `path`. Default 2, max 4. */
  depth?: number;
}

export interface ProjectsScanReposResult {
  path: string;
  /** Folder name, the default project name. */
  name: string;
  is_git: boolean;
  /** Primary first ("." when present), then by path. */
  candidates: RepoCandidate[];
  rejected?: RejectedFolder[];
  /** Set when the folder is already a project. */
  existing_project_id?: ProjectId | null;
  /** Stopped at 200 candidates or 20,000 folders. */
  truncated?: boolean;
}

export interface MemberState {
  path: string;
  name: string;
  status: MemberStatus;
  branch?: string | null;
  detached?: boolean;
  dirty_files: number;
  remote_url?: string | null;
  /** The member's own instruction file relative to the group folder (`api/AGENTS.md`). */
  instructions?: string | null;
}

/** A top-level entry of the group folder that may go in `Project.worktree_copy`. */
export interface CopyCandidate {
  name: string;
  is_dir: boolean;
}

export interface ProjectsMembersStatusResult {
  members: MemberState[];
  /** Which shared instruction files exist in the group folder. */
  agents_md: boolean;
  claude_md: boolean;
  /** Entries for "Also copy into worktrees", sorted by name. */
  copy_candidates?: CopyCandidate[];
  /** Repositories another machine added to this group that this machine is still adding, or could not add. */
  pending?: PendingMember[];
}

/** A repository another machine added to the same group, on its way to this machine. */
export interface PendingMember {
  /** Where it goes inside the group folder. */
  path: string;
  name: string;
  remote_url?: string | null;
  /** Set when the last try failed; absent while it is being added. Its `retry` is `projects.members.retry`. */
  problem?: Problem | null;
  /** Live clone progress while it is being added, as git last reported it. */
  progress?: CloneProgress | null;
  /** The person dismissed its clone failure: no problem shows, and it is not tried again until they ask. */
  dismissed?: boolean;
}

/** One git progress report from a background clone. */
/** `projects.clone.start`: clone a repository by its address into a new project (#461). */
export interface ProjectsCloneStartParams {
  url: string;
  /** The new folder; absent: named after the repository, beside most projects. */
  path?: string;
  name?: string;
  space_id?: SpaceId;
  /** Only the newest commit, for a fast first look. */
  shallow?: boolean;
}

export type ProjectCloneStatus = "cloning" | "failed" | "done";

/** One clone started by `projects.clone.start`, kept until dismissed or the daemon restarts. */
export interface ProjectClone {
  id: string;
  /** The address without credentials. */
  url: string;
  path: string;
  name: string;
  shallow: boolean;
  status: ProjectCloneStatus;
  progress?: CloneProgress;
  problem?: Problem;
  /** The project it became, once done. */
  project_id?: ProjectId;
  started_at: string;
}

export interface CloneProgress {
  /** `fetching` while objects transfer, `checking-out` while files are written. */
  phase: string;
  percent: number;
  bytes_done?: number | null;
  bytes_per_sec?: number | null;
}

/** One repository of the project as the map saw it. */
export interface ProjectMapRepo {
  /** Member path relative to the project folder; "." for a single project or the group folder itself. */
  path: string;
  name: string;
  /** The branch work lands on: the remote's default, else `main` or `master`, else the current branch. */
  default_branch?: string;
  /** The branch checked out when the map was built; absent when HEAD is detached. */
  branch?: string;
  /** Full HEAD commit id the map describes. */
  head: string;
  /** Tracked files counted, at most 20 000. */
  files: number;
  /** More files are tracked than were counted. */
  truncated?: boolean;
}

/** A directory (top two levels) with its tracked-file count. */
export interface ProjectMapArea {
  repo: string;
  /** Relative to the repository, '/'-separated; "." is the repository root. */
  path: string;
  files: number;
  /** Name from the manifest in this directory. */
  name?: string;
  /** `cargo`, `npm`, `go` or `python`, when a manifest is here. */
  manifest?: string;
}

/** A command the project itself documents. */
export interface ProjectMapCommand {
  repo: string;
  /** The file it comes from, relative to the repository. */
  source: string;
  /** Script, alias or target name; for a fenced block, the heading text copied verbatim. */
  name: string;
  run: string;
}

/** Commits per directory (two levels deep) over the last 30 days. */
export interface ProjectMapBusy {
  repo: string;
  path: string;
  commits: number;
}

export type ProjectMapChangeKind = "deleted" | "renamed";

/** A file deleted or renamed in the last 14 days. */
export interface ProjectMapChange {
  repo: string;
  kind: ProjectMapChangeKind;
  /** The path that is gone (deleted), or the new path (renamed). */
  path: string;
  /** Renamed only: the old path. */
  from?: string;
  commit: string;
  /** Commit date, strict ISO 8601. */
  date: string;
  subject: string;
}

/** A daemon-built, commit-stamped description of a project. Built from git and manifests only. */
export interface ProjectMap {
  built_at: string;
  repos: ProjectMapRepo[];
  layout: ProjectMapArea[];
  commands: ProjectMapCommand[];
  busy: ProjectMapBusy[];
  removed: ProjectMapChange[];
  /** What sessions receive: at most 6 KiB, starting `Map as of {repo}@{sha}`. */
  header: string;
}

export interface ProjectsMapResult {
  project_id: ProjectId;
  map: ProjectMap;
}

export interface ProjectsInstructionsCreateResult {
  /** Files written in the group folder, e.g. ["AGENTS.md", "CLAUDE.md"]. Never overwrites. */
  created: string[];
}

export const THREADS_WORKSPACE_PROGRESS_NOTIFICATION = "threads.workspace_progress";

export const THREADS_SESSION_PROGRESS_NOTIFICATION = "threads.session_progress";

export type SessionStartupPhase = "starting" | "waking";

/** Transient progress while a turn starts a fresh provider process or wakes a saved one. Keep only the newest per thread; clear it on `finished`. */
export interface ThreadsSessionProgress {
  thread_id: ThreadId;
  turn_id: TurnId;
  provider: ProviderKind;
  /** Configured name for a custom ACP agent (`provider === "acp"`); absent for built-ins. */
  provider_name?: string | null;
  phase: SessionStartupPhase;
  /** Startup ended (provider ready, failed, or cancelled): clear this thread's startup state. */
  finished?: boolean;
}

/** Transient progress while a thread's worktrees are prepared (`total: 1` for single-repo threads). Keep only the newest per thread; clear it on `finished`. */
export interface ThreadsWorkspaceProgress {
  thread_id: ThreadId;
  /** Repositories whose worktree exists. */
  done: number;
  total: number;
  /** Member path being created; absent for single-repo threads and at the end. */
  current?: string | null;
  /** A named setup step beyond creating worktrees (today: `"seeding"`). */
  step?: string | null;
  /** Display name of the repository being prepared. */
  name?: string | null;
  /** `"preparing"`, `"fetching"`, `"checking-out"`, or `"seeding"`; absent at the end. */
  phase?: string | null;
  /** Percent of the current phase git has reported (0-100), when known. */
  percent?: number | null;
  /** Files or objects handled in the current phase, when git reports them. */
  items_done?: number | null;
  /** Files or objects the current phase will handle, when git reports them. */
  items_total?: number | null;
  /** Bytes transferred in the current phase, when git reports them. */
  bytes_done?: number | null;
  /** Preparation ended (success, failure, or cancellation): clear this thread's progress. */
  finished?: boolean;
}

export interface ThreadsWorkspaceSkipParams {
  thread_id: ThreadId;
}

export interface ThreadsWorkspaceSkipResult {
  skipped: boolean;
}

export interface SpacesListResult {
  spaces: Space[];
  placements?: SpacePlacement[];
}
export interface SpacesCreateParams {
  name: string;
  color?: SpaceColor;
  logo?: SpaceLogo;
}
export interface SpacesUpdateParams {
  space_id: SpaceId;
  name?: string;
  color?: SpaceColor;
  logo?: SpaceLogo;
}
export interface SpacesDeleteParams {
  space_id: SpaceId;
}
export interface SpacesDeleteResult {
  /** The space the deleted space's projects moved to. */
  moved_to: SpaceId;
  moved_projects: number;
}
export interface SpacesReorderParams {
  /** Every space id exactly once, in the new order. */
  space_ids: SpaceId[];
}

export const SPACES_CHANGED_NOTIFICATION = "spaces.changed";

/** Sent after a space is created, updated, deleted or reordered, by any client. */
export interface SpacesChangedNotification {
  /** Every space after the change, in order. */
  spaces: Space[];
}

export interface ThreadsListParams {
  project_id?: ProjectId;
  include_archived?: boolean;
  /** Also return read-only subagent threads and delegated children; left out by default. */
  include_subagents?: boolean;
  /** Only the direct subagent and delegated children of this thread (implies `include_subagents`). */
  parent_thread_id?: ThreadId;
  /** Also return the hidden threads that record tool calls other machines made here; left out by default. */
  include_inbound?: boolean;
  /**
   * Only threads whose row or activity changed after this cursor (`head_seq` of an earlier result), archived ones
   * included so a client can drop them. Every returned thread's activity is replaced by its entry in `activity`, or
   * cleared when it has none. Daemons without cursors ignore it and return the full list without `head_seq`.
   */
  since_seq?: EventSeq;
  /** Every active or pinned thread plus at most this many newest settled threads per project; `omitted` counts the rest. */
  settled_limit?: number;
  /** With `settled_limit` and `project_id`: skip this many newest settled threads, to page older rows. */
  settled_offset?: number;
}

export interface ThreadMessagesListParams {
  thread_id: ThreadId;
  /** Only messages in these states; omit for every state. */
  states?: ThreadMessageState[] | null;
}

export interface ThreadMessagesListResult {
  /** Messages sent to or from the thread, oldest first, at most the newest 200. */
  messages: ThreadMessageRecord[];
}

export interface DelegationsWorktreeRemoveParams {
  /** The delegated child whose worktree to remove. */
  thread_id: ThreadId;
  /** Required when the worktree is dirty or its branch is unmerged. The branch is deleted only when merged. */
  force?: boolean;
}

export interface DelegationsRemoteListParams {
  /** The delegating thread on this machine. */
  parent_thread_id: ThreadId;
}

export interface DelegationsRemoteListResult {
  /** The thread's children on other machines, as this machine records them, oldest first. */
  children: RemoteChild[];
}

/**
 * This machine's record of one child on another machine changed (created, acknowledged, followed, settled).
 * Params: the whole `RemoteChild`. A client that missed one reads `delegations.remote_list` again.
 */
export const DELEGATIONS_REMOTE_CHANGED_NOTIFICATION = "delegations.remote_changed";

/**
 * Sent instead of `delegations.remote_changed` notifications a client was too slow to take: some records changed
 * unseen, and the client reads `delegations.remote_list` again for the parents it shows. Params: `{}`.
 */
export const DELEGATIONS_REMOTE_RESYNC_NOTIFICATION = "delegations.remote_resync";

export interface ThreadsListResult {
  threads: Thread[];
  activity?: ThreadActivitySummary[];
  /** The event head this list reflects; the next `since_seq`. Absent from daemons without list cursors. */
  head_seq?: EventSeq;
  /** With `settled_limit`: settled threads per project that this result left out. */
  omitted?: ProjectThreadCount[];
  /** Archived top-level threads per project, on reads that leave archived threads out. Absent from daemons that cannot unarchive. */
  archived?: ProjectThreadCount[];
  /** True only when `threads` holds every thread on the machine, unrestricted and unbounded. Absent means absence proves nothing. */
  complete?: boolean;
}

export interface ProjectThreadCount {
  project_id: ProjectId;
  count: number;
}

export interface ThreadsSearchParams {
  project_id?: ProjectId | null;
  all_projects?: boolean;
  query?: string | null;
  include_archived?: boolean;
  /** Only archived threads (the archive search). Implies archived threads are in scope. */
  archived_only?: boolean;
  /** Only threads updated at or after this time. */
  updated_after?: DateTime | null;
  /** Only threads updated before this time. */
  updated_before?: DateTime | null;
  /** Only threads that changed files: some turn's checkpoint ends on a different commit than it started. */
  has_changes?: boolean;
  cursor?: string | null;
  limit?: number;
}

export interface ThreadSearchHit {
  thread: Thread;
  snippet?: string | null;
  matched_at?: DateTime | null;
  /** Event sequence of the matched message; absent for title-only/browse hits and older daemons. */
  matched_seq?: EventSeq | null;
  /** Message id of the matched message (the find hit's `item_id`). */
  matched_item_id?: MessageId | null;
}

export interface ThreadsSearchResult {
  threads: ThreadSearchHit[];
  next_cursor?: string | null;
}

export interface ThreadReadMessage {
  seq: EventSeq;
  turn_id?: TurnId | null;
  role: "user" | "assistant" | "system";
  text: string;
  text_offset: number;
  next_text_offset?: number | null;
  text_truncated: boolean;
  created_at: DateTime;
  attribution: {
    kind: "user" | "agent";
    thread_id?: ThreadId | null;
  };
}

export interface ThreadsReadResult {
  thread: Thread;
  messages: ThreadReadMessage[];
  next_before_seq?: EventSeq | null;
  through_seq: EventSeq;
}

export interface ThreadsCreateParams {
  /** Pin the selected account, including the CLI account. */
  pin_account?: boolean;
  /** Omit to create a free chat in its own daemon-owned folder. */
  project_id?: ProjectId;
  provider: ProviderInstance;
  model?: string;
  effort?: string;
  permission_mode?: PermissionMode;
  /** Interaction mode the thread starts in (#111); absent is `default`. A first `message` in this call already runs in it. */
  interaction_mode?: InteractionMode;
  use_worktree?: boolean;
  /** Branch to start from: a worktree forks from it, a local thread switches to it first. */
  base_branch?: string;
  title?: string;
  message?: UserMessage;
  /** Client-chosen id (UUID v7) for the new thread. A repeat with the same id returns that thread, never a second one, and sends `message` only if it was not delivered. */
  thread_id?: ThreadId;
  /** The client's id for `message` (as `threads.send` `message_id`); a repeat is answered from the first delivery. */
  message_id?: MessageId;
  /** Group projects, worktree mode: member paths to include. Omit for all; ignored in local mode. */
  members?: string[];
  /** Additional folders for the thread (#997). Omit for every folder at the project's access; `[]` for the main folder only. */
  roots?: ThreadRootChoice[];
  /** Group projects: base branch per member path (worktree fork point, or the branch a local checkout switches to). */
  base_branches?: Record<string, string>;
  /** The selection this chat was started from (#290); the quoted text travels in `message`. */
  quoted_from?: QuotedFrom;
  /** The model-comparison group this run belongs to (#42); recorded on the thread. */
  comparison_group_id?: string;
  /** A person starting this chat from a composer: remember the picked base branch for the project and start a worktree from its newest commit. Absent: agents, schedules and handoffs keep their starting commit. */
  fresh_base?: boolean;
}

export interface ThreadsPrewarmParams {
  /** The client-chosen id the later `threads.create` will carry. */
  thread_id: ThreadId;
  pin_account?: boolean;
  /** Omit for a free chat, as in `threads.create`. */
  project_id?: ProjectId;
  provider: ProviderInstance;
  model?: string;
  effort?: string;
  permission_mode?: PermissionMode;
  use_worktree?: boolean;
  base_branch?: string;
}

export interface ThreadsPrewarmResult {
  /** A session is starting (or already warm) for this draft. */
  prewarmed: boolean;
  /** Why nothing was started. For logs; the composer shows nothing either way. */
  reason?: string;
}

export interface ThreadsPrewarmCancelParams {
  thread_id: ThreadId;
}

export interface ThreadsPrewarmCancelResult {
  released: boolean;
}

export interface ThreadsGetParams {
  thread_id: ThreadId;
  /** Newest entries, 1..500. Omit for the complete transcript. */
  transcript_limit?: number;
  before_seq?: EventSeq;
  /** Snapshot barrier for loading history while live events continue. */
  through_seq?: EventSeq;
  /** When false, large settled tool results are omitted from the page. */
  include_tool_output?: boolean;
  /** When true, completed output-delta streams are marked for exact lazy hydration. */
  defer_tool_stream?: boolean;
  /** When true, a page also returns the earlier rows of its oldest turn, so it starts at a turn boundary. */
  whole_turns?: boolean;
  /** With before_seq: only the transcript page; thread-wide state comes back empty. */
  transcript_only?: boolean;
  /** Size the page by turns, rows and bytes instead of `transcript_limit`. Older daemons ignore it and use `transcript_limit`. */
  page_budget?: TranscriptPageBudget;
}

/** A transcript page of about `turns` user turns, at most `max_rows` rows and `max_bytes` serialized bytes. */
export interface TranscriptPageBudget {
  turns: number;
  max_rows: number;
  max_bytes: number;
}

export interface ThreadsRecoverOmpAnswerParams { thread_id: ThreadId; turn_id: TurnId }
export interface ThreadsRecoverOmpAnswerResult { recovered: boolean; native_entry_id: string; block_count: number; correction_seq: EventSeq }

export interface ThreadsToolOutputParams {
  thread_id: ThreadId;
  tool_call_id: string;
  start_seq?: EventSeq;
  through_seq?: EventSeq;
  /** Include the exact persisted output-delta stream for this invocation. */
  include_tool_stream?: boolean;
}

export interface ThreadsToolOutputResult {
  output: JsonValue;
  /** Exact concatenation of persisted output deltas for this invocation. */
  stream?: string;
  /** Deltas exist but were not returned because stream hydration was not requested. */
  stream_omitted?: boolean;
  is_error: boolean;
}

/** Find in thread (⌘F): every match in the thread's whole persisted history, tool results included. */
export interface ThreadsFindParams {
  thread_id: ThreadId;
  /** A plain substring of one line, up to 1,000 characters. Empty only with a date range (date-only results). */
  query: string;
  /** Case-insensitive unless true. */
  case_sensitive?: boolean;
  /** 1..1000, default 500. */
  limit?: number;
  /** Skip this many matches; the whole history is still searched and counted. */
  offset?: number;
  /** Only rows at or after this instant (ISO 8601). */
  from_at?: string;
  /** Only rows before this instant (exclusive). */
  to_at?: string;
}
export type ThreadFindPart = "message" | "reasoning" | "tool_input" | "tool_output";
export type ThreadFindRole = "user" | "assistant" | "tool";
export interface ThreadFindHit {
  /** The transcript row's `seq`. */
  seq: EventSeq;
  turn_id?: TurnId;
  part: ThreadFindPart;
  /** The row's message id or tool call id. */
  item_id: string;
  /** Start of the match in that part's text, in UTF-16 code units. */
  offset: number;
  length: number;
  /** The match with some text around it, on one line. */
  snippet: string;
  /** Who wrote the row; older daemons leave it out. */
  role?: ThreadFindRole;
  /** When the row was written; older daemons leave it out. */
  at?: string;
}
export interface ThreadsFindResult {
  /** In transcript order. */
  hits: ThreadFindHit[];
  /** More matches exist beyond this page. */
  truncated?: boolean;
  /** Every match in the searched history; older daemons leave it out. */
  total?: number;
  through_seq: EventSeq;
}

/** Export a thread as a ZIP built on the thread's own machine; fetch it from `GET /exports/{export_id}`. */
export interface ThreadsExportParams {
  thread_id: ThreadId;
}
export interface ThreadsExportResult {
  /** Held by the daemon for about an hour, then swept. */
  export_id: string;
  /** Suggested archive name, from the thread title. */
  file_name: string;
  size_bytes: number;
  entries: number;
  attachments_included: number;
  /** Named in the archive but not included (over the size cap, or missing). */
  attachments_listed: number;
  through_seq: EventSeq;
}

export interface AsyncQuestionRequest { id: string; questions: { title: string; options: string[] }[] }
export interface ThreadsAnswerParams { thread_id: ThreadId; request_id: string; answers: string[] }
export interface TranscriptOpeningGap {
  turn_id: TurnId;
  after_seq: EventSeq;
  before_seq: EventSeq;
  skipped_rows: number;
}
export interface ThreadsGetResult {
  notes?: ThreadNotes;
  /** Pinned messages in transcript order. Empty on transcript-only pages and older daemons. */
  pins?: MessagePin[];
  /** The persistent goal, `null` when none is set; absent from older daemons. */
  goal?: ThreadGoal | null;
  pending_questions?: AsyncQuestionRequest[];
  provider_commands?: ProviderCommand[];
  provider_usage?: ProviderUsage;
  thread: Thread;
  transcript: TranscriptEntry[];
  next_before_seq?: EventSeq | null;
  /** Opening page of one turn too long for the page: its prompt, then this gap, then the tail (#532). */
  opening_gap?: TranscriptOpeningGap | null;
  pending_approvals: ApprovalRequest[];
  runtime_tasks?: RuntimeTask[];
  /**
   * The event head read before this snapshot was projected: every event at or below it is reflected. Absent from
   * older daemons.
   */
  as_of_seq?: EventSeq;
}

export interface ThreadNotes {
  text: string;
  revision: number;
}

/** A thread's persistent goal (#114): supplied to the agent on every turn
 * while not paused, kept outside the message history. */
export interface ThreadGoal {
  text: string;
  /** Stored but withheld from the agent until resumed. */
  paused?: boolean;
  revision: number;
  updated_at: string;
}
/** The longest goal the daemon accepts, in characters. */
export const MAX_THREAD_GOAL_CHARS = 2000;

/** One message the user pinned in a thread. `preview` is captured at pin time;
 *  `reverted` marks a pin whose turn was rewound away (kept, never dropped). */
export interface MessagePin {
  message_id: MessageId;
  turn_id: TurnId;
  seq: EventSeq;
  role: "user" | "assistant";
  preview: string;
  pinned_at: string;
  reverted?: boolean;
}

/** One device's manual "mark unread" on a thread (#50). The daemon keeps
 * the marks, so every client of the thread's machine reflects them and they
 * survive restarts. A mark is scoped to the device that made it; `token`
 * names this instance, and a read receipt must carry it to clear the mark. */
export interface ManualUnreadMark {
  thread_id: ThreadId;
  device_id: string;
  token: string;
  marked_at: string;
}

export const THREADS_UNREAD_CHANGED_NOTIFICATION = "threads.unread.changed";
export interface ThreadsUnreadChangedNotification {
  marks: ManualUnreadMark[];
}

/** A generated summary of a thread's settled history, cached with the thread. A reading aid only. */
export interface ThreadRecap {
  /** Markdown with Objective / Decisions / Current state / Open items sections. */
  text: string;
  /** When this recap was generated (RFC 3339). */
  generated_at: DateTime;
  /** The last settled turn the recap covers. */
  through_turn_id: TurnId;
  /** Event sequence of that turn's settlement; the coverage point. */
  through_seq: EventSeq;
  /** Number of turns started at or before `through_seq`. */
  turn_count: number;
  /** Newer history-changing events exist past `through_seq`. */
  stale: boolean;
}

/** The recap a thread carries, plus generation state. A failure never clears an older recap. */
export interface ThreadRecapState {
  recap?: ThreadRecap | null;
  /** A generation is running on the thread's machine right now. */
  generating?: boolean;
  /** Why the last generation failed, in plain language. Cleared by a success. */
  error?: string | null;
}

/** `threads.aside` (`/btw`): a side question answered from the thread's transcript, running turn included,
 * by a helper model while the agent keeps working. Nothing reaches the agent or the transcript. */
export interface ThreadAsideAnswer {
  /** Markdown. */
  answer: string;
  /** The last thread event the answer read: later output is not covered. */
  through_seq: number;
  /** A turn was still running when the transcript was read. */
  running: boolean;
}

// ---- notes ----

// ---- in-app browser preview ----
export type PreviewTargetInfo =
  | { kind: "file"; path: string; root: string; in_project: boolean }
  | { kind: "server"; url: string; port: number }
  | { kind: "external"; url: string };
export interface PreviewFolderRequest { folder: string; grantable: boolean }
/** Server-only opening on the serving daemon; never opens files or grants folders. */
export interface PreviewServerOpenParams { url: string; proxy?: boolean }
export interface PreviewOpenResult {
  target: PreviewTargetInfo;
  ticket?: string;
  /** HTTP path to load, e.g. `/preview-files/{ticket}/mock/index.html`. */
  path?: string;
  needs_permission?: PreviewFolderRequest;
}
export type PreviewProbeError = "connection_refused" | "timed_out" | "dns" | "tls" | "http_status" | "not_http";
export interface PreviewFrameBlock { header: "x-frame-options" | "content-security-policy" | string; value: string }
export interface PreviewProbeResult {
  reachable: boolean;
  status?: number;
  error?: PreviewProbeError;
  blocked_by?: PreviewFrameBlock;
  title?: string;
  /** The page's site icon as a bounded data URL, fetched by the daemon from the same host. */
  favicon?: string;
  location?: string;
}
export interface PreviewServer {
  url: string;
  port: number;
  host: string;
  pid?: number;
  process_name?: string;
  cwd?: string;
  title?: string;
  favicon?: string;
  framework?: string;
  in_project?: boolean;
}
export interface PreviewServersListResult {
  servers: PreviewServer[];
  scanned_at: string;
  method: "lsof" | "proc" | "common_ports" | string;
}
export const PREVIEW_OPEN_REQUESTED_NOTIFICATION = "previews.open_requested";
export interface PreviewOpenRequestedNotification {
  thread_id: ThreadId;
  target: string;
  title?: string;
  requested_by_agent: boolean;
}

export const NOTES_CHANGED_NOTIFICATION = "notes.changed";

export type NoteId = Uuid;
export type NoteScope = "global" | "project" | "thread";
/** What a project note is for: the user's brief, or the setup note the Coordinator keeps. Ordinary notes (memory) have no role. */
export type ProjectNoteRole = "brief" | "setup";
/** What kind of memory a project note holds. Decision and gotcha notes are history: agents add dated claims instead of rewriting them. */
export type NoteCategory = "preference" | "decision" | "convention" | "gotcha";
/** Why a note may be outdated: a claim cites a file that changed since the commit it names. */
export interface StaleInfo {
  /** The cited path that changed, as the note writes it. */
  path: string;
  /** Short id of the latest commit that changed it. */
  commit: string;
}

/** A note without its body, as listed. */
export interface NoteSummary {
  id: NoteId;
  scope: NoteScope;
  /** The project of a project note, or the thread's project for a thread note. */
  project_id?: ProjectId | null;
  thread_id?: ThreadId | null;
  /** A thread note's title is the thread's title. */
  title: string;
  /** Plain-text excerpt of the body, markdown syntax removed, at most 240 characters. */
  preview: string;
  checklist: { done: number; total: number };
  pinned: boolean;
  /** Content revision: bumps when the title or body changes. 0 = no saved note yet. */
  revision: number;
  created_at: string;
  updated_at: string;
  /** Set while the note is in Recently deleted. */
  deleted_at?: string | null;
  /** Where a deleted note came from once its project or thread was removed, e.g. "koko" or "koko › Fix login". */
  origin?: string | null;
  /** The thread whose agent created the note with its native tools. Absent for notes the user wrote; agents may only append to those. */
  created_by_thread?: ThreadId | null;
  /** Set on a project's brief and setup notes (one of each per project). Only the user edits the brief; only the project's Coordinator writes the setup note. */
  project_role?: ProjectNoteRole | null;
  /** The kind of memory this note holds. Absent for ordinary notes. */
  category?: NoteCategory | null;
  /** Set when a claim cites a file that changed after its commit; computed by the daemon from git. Show "May be outdated · {path} changed". */
  stale?: StaleInfo | null;
  /** A project note without a category written before categories existed (see `NotesListResult.history_since`). Show "Undated, before {date}". */
  undated?: boolean;
}

export interface Note extends NoteSummary {
  /** Markdown. */
  body: string;
}

export interface NotesCreateParams {
  /** Only "global" or "project"; thread notes are created by `notes.update` with `thread_id`. */
  scope: NoteScope;
  project_id?: ProjectId | null;
  title?: string;
  body?: string;
  /** Creates the project's pinned brief or setup note (scope "project" with a `project_id`). Absent for an ordinary note. */
  project_role?: ProjectNoteRole | null;
  category?: NoteCategory | null;
}

export interface NotesUpdateParams {
  /** Exactly one of `id` or `thread_id`. `thread_id` with `expected_revision: 0` creates the thread's note. */
  id?: NoteId | null;
  thread_id?: ThreadId | null;
  /** Fails with CONFLICT (-32004) when the note changed elsewhere. */
  expected_revision: number;
  /** Ignored for thread notes. */
  title?: string | null;
  body?: string | null;
  /** Sets the note's category. Absent leaves it as it is. */
  category?: NoteCategory | null;
  /** Removes the note's category. Not together with `category`. */
  clear_category?: boolean;
}

/** Result of `notes.list`. */
export interface NotesListResult {
  notes: NoteSummary[];
  /** When categories were introduced. Uncategorized project notes created before it are `undated`. */
  history_since?: string | null;
  /** Which machine each note came from and which were left out. Only when `machine` was given (S2). */
  federation?: Federation | null;
}

/** Stale notes a project needs before the Coordinator offers to tidy them. */
export const NOTES_TIDY_THRESHOLD = 5;
/** Days the "Tidy notes" offer stays quiet after "Not now". */
export const NOTES_TIDY_SNOOZE_DAYS = 7;

/** The state of a project's "Tidy notes" card ("N notes may be outdated"). */
export interface TidyOffer {
  /** Live project notes whose claims cite files that changed since. */
  stale: NoteId[];
  /** Show the card: at least `NOTES_TIDY_THRESHOLD` stale notes and not snoozed. */
  offer: boolean;
  /** While set and in the future, the offer is snoozed. */
  snoozed_until?: string | null;
}

// ---- user tasks ("tasks.items.*"; `tasks.list` is runtime agent work) ----

export const TASK_ITEMS_CHANGED_NOTIFICATION = "tasks.items.changed";

export type TaskItemId = Uuid;
export type TaskScope = "global" | "project";
/** `running` and `needs_review` are owned by the latest run; the rest are set by the user. */
export type TaskStatus = "inbox" | "todo" | "running" | "needs_review" | "done" | "canceled";
/** 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear order). */
export type TaskPriority = 0 | 1 | 2 | 3 | 4;

export interface TaskRun {
  thread_id: ThreadId;
  /** 1-based within the task. */
  number: number;
  provider: ProviderInstance;
  model?: string | null;
  started_at: string;
  ended_at?: string | null;
  /** Live: "running" | "waiting" (approval or question). Settled: "completed" | "failed" | "interrupted". */
  state: "running" | "waiting" | "completed" | "failed" | "interrupted";
  /** What the agent is doing now, e.g. "Editing crates/koko-drivers/src/cursor.rs". Running runs only. */
  activity?: string | null;
  /** Lines added/removed by the run's changes, when known. */
  diff?: { added: number; removed: number; files: number } | null;
  /** Notes sent with this run and the revision each was at. */
  notes?: { note_id: NoteId; revision: number }[];
}

export interface TaskItem {
  id: TaskItemId;
  /** Display id such as "ADE-14"; global tasks use "TSK". Never reused. */
  key: string;
  scope: TaskScope;
  project_id?: ProjectId | null;
  title: string;
  /** Markdown: description, optionally followed by acceptance criteria as a checklist. */
  body: string;
  status: TaskStatus;
  priority: TaskPriority;
  /** Position within its status column (ascending). */
  rank: number;
  /** Notes attached as context. */
  note_ids: NoteId[];
  /** The note whose checklist line created this task, if any. */
  source_note_id?: NoteId | null;
  /** Saved follow-up text to include in the next run (when no run is idle to receive it). */
  pending_followup?: string | null;
  runs: TaskRun[];
  /** Content revision for title/body edits; conflicts use CONFLICT (-32004). */
  revision: number;
  created_at: string;
  updated_at: string;
  /** When the status last changed. */
  status_changed_at: string;
  /** The thread whose agent created the task with its native tools. Absent for tasks the user created; agents may only append to and check items of those. */
  created_by_thread?: ThreadId | null;
}

export interface TaskItemsCreateParams {
  scope: TaskScope;
  project_id?: ProjectId | null;
  title: string;
  body?: string;
  /** Default "inbox". Only user statuses are accepted. */
  status?: TaskStatus;
  priority?: TaskPriority;
  note_ids?: NoteId[];
  /** Create from a checklist line: the daemon rewrites that line to carry `[KEY](koko://task/<id>)`. */
  source?: { note_id: NoteId; line_text: string } | null;
}

export interface TaskItemsUpdateParams {
  id: TaskItemId;
  /** Required when title or body change. */
  expected_revision?: number | null;
  title?: string | null;
  body?: string | null;
  /** User statuses only: inbox, todo, done, canceled. A status without `before_id` places the task at the end of that column. */
  status?: TaskStatus | null;
  priority?: TaskPriority | null;
  /** Move between Global and a project (re-keys only if it has no runs). */
  scope?: TaskScope | null;
  project_id?: ProjectId | null;
  note_ids?: NoteId[] | null;
  /** Replaces the saved follow-up; an empty string clears it. */
  pending_followup?: string | null;
  /** Place before this task in the target status column (it must be in that column). */
  before_id?: TaskItemId | null;
}

export interface TaskItemsSendParams {
  id: TaskItemId;
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  use_worktree?: boolean | null;
  base_branch?: string | null;
  /** Required for global tasks: where the run happens. */
  project_id?: ProjectId | null;
  /** The (possibly edited) prompt text. Exactly one of `prompt` or `message` is required. */
  prompt?: string;
  /** The full first message (text, mentions, skills, files, thread references, attachments). The daemon adds a `koko://task/<id>` mention for this task at the start when the message has none; the provider's copy expands it to the task. */
  message?: UserMessage;
  /** Notes attached as `koko://note/<id>` mentions; the daemon expands them in the provider's copy only. Only the notes listed here are sent. A saved `pending_followup` is cleared by the send (the prompt is expected to include it). */
  note_ids?: NoteId[];
  /** Client-chosen id for the run's thread (see `ThreadsCreateParams.thread_id`). A repeat returns the run it started; after a failed first message the thread is kept for a retry with this id. */
  thread_id?: ThreadId;
  /** The client's id for the first message. */
  message_id?: MessageId;
}

/** One run per task (`separate`, started in parallel), or one thread that every task records a run for (`combined`). */
export type TaskBatchMode = "separate" | "combined";

/** Send several tasks to an agent at once. Mirrors `TaskItemsSendParams` with `ids`; the same message and agent settings apply to every task. */
export interface TaskItemsSendBatchParams {
  /** The tasks to send, in order. Repeats are ignored. At most 200. */
  ids: TaskItemId[];
  /** Defaults to `separate`. */
  mode?: TaskBatchMode;
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  use_worktree?: boolean | null;
  base_branch?: string | null;
  /** The project to run global tasks in. Required when any task is global; a project's tasks run in their own project. */
  project_id?: ProjectId | null;
  /** The prompt text. Exactly one of `prompt` or `message` is required. The daemon adds a `koko://task/<id>` mention for each task at the start. */
  prompt?: string;
  /** The full first message. Each task's mention is added at the start when the message has none for it. */
  message?: UserMessage;
  /** Notes attached as `koko://note/<id>` mentions to every run. */
  note_ids?: NoteId[];
}

/** A combined run lists every task with the same thread. */
export interface TaskBatchStarted {
  task: TaskItem;
  thread_id: ThreadId;
}

/** A task that did not start; `reason` is words for the user, such as "Already running". */
export interface TaskBatchSkipped {
  id: TaskItemId;
  reason: string;
}

export interface TaskItemsSendBatchResult {
  started: TaskBatchStarted[];
  skipped: TaskBatchSkipped[];
}

export interface TaskItemsFollowupParams {
  id: TaskItemId;
  /** Plain text. Exactly one of `text` or `message` is required. */
  text?: string;
  /** The full follow-up, sent or queued as is. With no run to receive it, text and references are saved as readable text; attachments are refused. */
  message?: UserMessage;
}

// ---- MCP gateway ("mcp_gateway.*", #201) ----

/** MCP servers configured once on this machine and offered to its threads' agents through Koko's own
 * `koko` server, as `<server>__<tool>`. Off by default. Secret values live in the daemon's secret
 * store: views carry `secret: true` and no value, and a save with an empty secret keeps the stored one. */
export const MCP_GATEWAY_MAX_SERVERS = 30;

export interface McpGatewayValue {
  value?: string | null;
  secret?: boolean;
}

export type McpGatewayTransport =
  | { kind: "stdio"; command: string; args?: string[]; cwd?: string | null; env?: Record<string, McpGatewayValue> }
  | { kind: "http"; url: string; headers?: Record<string, McpGatewayValue> };

/** Each list narrows the threads that see the server; a missing list does not narrow. */
export interface McpGatewayScope {
  projects?: ProjectId[] | null;
  threads?: ThreadId[] | null;
  harnesses?: ProviderKind[] | null;
}

export interface McpGatewayServer {
  /** Lowercase letter first, then lowercase letters, digits, `-` or `_`; not starting with "koko". */
  name: string;
  enabled?: boolean;
  transport: McpGatewayTransport;
  scope?: McpGatewayScope;
  /** Absent means `auto`: one process per thread for a browser-driving local server, one shared process otherwise. */
  process?: McpGatewayProcess;
  /** Keep a local server running while no thread uses it. Absent (false): it stops after a quiet period and starts again when needed. */
  keep_running?: boolean;
}

/** How many processes a local server runs. */
export type McpGatewayProcess = "auto" | "shared" | "per_thread";

export type McpGatewayServerState = "connected" | "needs_sign_in" | "failed" | "not_running" | "off" | "unknown";

export interface McpGatewayServerStatus {
  state: McpGatewayServerState;
  problem?: string | null;
  tools?: string[];
  omitted_tools?: string[];
  missing_secrets?: string[];
  missing_variables?: string[];
  checked_at?: string | null;
  /** Stopped because no thread used it for a while; it starts again when needed. */
  stopped_idle?: boolean;
}

export interface McpGatewayServerView {
  server: McpGatewayServer;
  status: McpGatewayServerStatus;
  /** The process mode in effect, with `auto` decided. */
  per_thread?: boolean;
}

export interface McpGatewayView {
  enabled: boolean;
  servers: McpGatewayServerView[];
  max_servers: number;
}

export type McpGatewayOperationState = "running" | "completed" | "failed" | "interrupted";

/** One tool call, journaled before it is sent. An interrupted call was never sent again. */
export interface McpGatewayOperation {
  id: string;
  server: string;
  tool: string;
  thread_id: ThreadId;
  state: McpGatewayOperationState;
  started_at: string;
  finished_at?: string | null;
  problem?: string | null;
}

/** Adding a server found in an agent's own settings copies its secret values inside the daemon. */
export interface McpGatewayFoundRef {
  harness: ProviderKind;
  name: string;
}

/** A server an agent's own settings name. Literal header and environment values come back as secrets with no value. */
export interface McpGatewayFoundServer {
  harness: ProviderKind;
  name: string;
  server: McpGatewayServer;
  added?: boolean;
}

// ---- schedules ("schedules.*", #297) ----

export const SCHEDULES_CHANGED_NOTIFICATION = "schedules.changed";

export type ScheduleId = string;

/** When a schedule runs. `daily`, `weekly` and `cron` are read in the schedule's `time_zone`. */
export type ScheduleTiming =
  | { kind: "once"; at: string }
  | { kind: "every_hours"; hours: number; from: string }
  /** Due `minutes` after the previous run finishes. */
  | { kind: "after_finish"; minutes: number }
  | { kind: "daily"; time: string }
  /** `days`: 0 is Sunday. */
  | { kind: "weekly"; days: number[]; time: string }
  /** Minute, hour, day of month, month, day of week. */
  | { kind: "cron"; expr: string };

export type ScheduleMachine =
  | { kind: "home" }
  | { kind: "fixed"; machine_id: string; name: string }
  /** Any online machine with the project, the home machine first. */
  | { kind: "any" };

export type ScheduleThreadPolicy = "continue" | "new_each" | "fresh_session";
/** What deleting a schedule does with the threads its runs started (#301). The default keeps them. */
export type ScheduleSessionsOnDelete = "keep" | "archive" | "delete";
export interface SchedulesDeleteResult {
  stopped?: number;
  archived?: number;
  deleted?: number;
  /** Machines whose in-progress run could not be stopped, by name. Only with `keep`. */
  unreachable?: string[];
}
export type ScheduleMissed = "run_once" | "skip";
/** How a run for a kept thread is delivered while a turn is in progress (#531). Absent means `"queue"`. */
export type ScheduleDelivery = "queue" | "steer_or_start";

export interface ScheduleDraft {
  /** Empty: the prompt's first line. */
  name: string;
  /** Empty only for a script-only schedule (`script` set). */
  prompt: string;
  /** Pre-run check command: exit zero runs, non-zero skips with its output recorded. */
  pre_run_check?: string | null;
  /** Script-only execution: this command runs instead of a prompt; no thread is created. */
  script?: string | null;
  project_id: ProjectId;
  provider: ProviderInstance;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  machine: ScheduleMachine;
  timing: ScheduleTiming;
  /** IANA name; empty for the home machine's zone. */
  time_zone: string;
  thread_policy: ScheduleThreadPolicy;
  /** Absent from older daemons and for the default: queue behind the running turn. */
  delivery?: ScheduleDelivery;
  missed: ScheduleMissed;
  enabled: boolean;
}

export type ScheduleRunTrigger = "scheduled" | "catch_up" | "manual";
export type ScheduleRunOutcome = "starting" | "started" | "skipped" | "succeeded" | "failed";

export interface ScheduleRun {
  id: string;
  schedule_id: ScheduleId;
  /** Absent for Run now. */
  due_at?: string | null;
  /** Missed due times this run stands for. */
  occurrences: number;
  trigger: ScheduleRunTrigger;
  started_at: string;
  /** Empty for the schedule's home machine. */
  machine_id?: string;
  machine_name: string;
  thread_id?: ThreadId | null;
  outcome: ScheduleRunOutcome;
  /** A steer-or-start prompt waiting in the thread's queue: outcome stays `"starting"` until delivery. */
  queued?: boolean;
  reason?: string | null;
  /** Due time and delay, worded for a person, when the run was meaningfully late. */
  late_note?: string | null;
  /** The lateness followed sleep, on sleep evidence rather than a clock gap alone. */
  after_sleep?: boolean;
  /** When its turn ended, here or as the machine that ran it reported. */
  ended_at?: string | null;
  /** The pre-run check's bounded output, when one ran. */
  check_output?: string | null;
  /** A script-only run's bounded output. */
  output?: string | null;
}

/** The thread a kept thread became on another machine after a move. */
export interface MovedThreadTarget {
  thread_id: ThreadId;
  /** The machine the thread is on now; empty for the schedule's home machine. */
  machine_id?: string;
  /** That machine's name when the move was recorded. */
  machine_name?: string;
}

export interface Schedule extends ScheduleDraft {
  id: ScheduleId;
  /** Absent when paused or when a one-time schedule has run. */
  next_run_at?: string | null;
  /** `continue`: the kept thread. */
  thread_id?: ThreadId | null;
  thread_machine_id?: string;
  last_run?: ScheduleRun | null;
  created_at: string;
  updated_at: string;
  /** The machine that keeps it (stores it and fires its timer). Empty outside a network and from older daemons. */
  home_machine_id?: string;
  /** Why the daemon paused it on its own (the kept thread moved, or repeated permission blocks), worded for a person. */
  paused_reason?: string | null;
  /** Why a due run is waiting before it starts (a confirmed wake after sleep, or a free run slot), worded for a person. Set by the home daemon while the wait lasts. */
  waiting_reason?: string | null;
  /** When the home daemon removes this finished one-time schedule and its run history (#1523). The date is
   *  persisted when it first becomes eligible, a full grace period ahead, and cleared by an edit, run or
   *  pause. Absent while it can still run or needs a person, and from older daemons. Its threads and files
   *  are kept. */
  cleanup_at?: string | null;
  /** Where the kept thread went, when the schedule is paused because it moved. */
  moved_thread?: MovedThreadTarget | null;
  /** Set when it comes from the repository's `.koko/schedules.json` (#300): its settings follow the file, and it runs
   * only while approved on this machine. */
  repo?: ScheduleRepoSource | null;
  /** Set when an agent proposed it (#106). It runs only while a person approved its current content; an agent's
   * revision or an edit of what it runs or when changes that content, so it waits for approval again. */
  proposal?: ScheduleProposal | null;
  /** Unresolved failed runs since a person last opened it (#106); a later started, succeeded, skipped,
   * or still-starting run supersedes older failures. `schedules.mark_seen` clears the count. Absent: none. */
  unseen_failed_runs?: number;
}

/** An agent's proposal behind a schedule (#106), and whether a person approved its current content. */
export interface ScheduleProposal {
  /** The thread whose agent proposed it. */
  thread_id: ThreadId;
  /** When the latest revision was proposed. */
  proposed_at: string;
  /** 1 for the first proposal; each change to what it runs or when adds one. */
  revision: number;
  /** SHA-256 (hex) of what it runs and when, as it is now. Pass it to `schedules.approve`. */
  content_hash: string;
  /** The content hash a person approved. It runs only while this equals `content_hash`. */
  approved_hash?: string | null;
}

/** Approved for exactly what it runs now (#106). */
export function proposalApproved(proposal: ScheduleProposal): boolean {
  return proposal.content_hash !== "" && proposal.approved_hash === proposal.content_hash;
}

/** Where a repository keeps its shared schedules, relative to the project folder (#300). */
export const REPO_SCHEDULES_FILE = ".koko/schedules.json";

/** A shared schedule's entry in the repository file, and whether this machine approved it (#300). */
export interface ScheduleRepoSource {
  /** The entry's key in the file. */
  key: string;
  /** SHA-256 of the entry as the daemon last read it; empty while it can't be read. */
  content_hash: string;
  /** The content hash approved on this machine. It runs only while this equals `content_hash`. */
  approved_hash?: string | null;
  /** When it left the repository: it never runs again, and its history stays. */
  retired_at?: string | null;
  /** Why the entry can't be read now. */
  problem?: string | null;
}

export type ScheduleRepoState = "pending" | "approved" | "changed" | "invalid" | "retired";

/** A shared schedule's standing on this machine (the daemon's `ScheduleRepoSource::state`). */
export function scheduleRepoState(repo: ScheduleRepoSource): ScheduleRepoState {
  if (repo.retired_at) return "retired";
  if (repo.content_hash && repo.approved_hash === repo.content_hash) return "approved";
  if (!repo.content_hash) return "invalid";
  return repo.approved_hash ? "changed" : "pending";
}

/** A project whose shared-schedule file can't be read as a whole. */
export interface RepoScheduleProblem {
  project_id: ProjectId;
  file: string;
  message: string;
}

export interface SchedulesChangedNotification {
  schedule?: Schedule | null;
  deleted_id?: ScheduleId | null;
  /** A block or pause to surface at once, even when the schedule is otherwise quiet. */
  attention?: string | null;
}

export interface SchedulesPreviewResult {
  times: string[];
  /** Why the timing isn't valid, worded for a person. */
  error?: string | null;
}

export interface TaskItemsChangedNotification {
  task?: TaskItem | null;
  deleted_id?: TaskItemId | null;
}

export interface NotesChangedNotification {
  /** The note after the change, including soft deletes and restores. */
  note?: NoteSummary | null;
  /** Set instead of `note` when a note was permanently removed. */
  purged_id?: NoteId | null;
}

export interface ThreadsUpdateParams {
  thread_id: ThreadId;
  title?: string;
  pinned?: boolean;
  permission_mode?: PermissionMode;
  model?: string;
  effort?: string;
  /** "Never auto-settle" (`true`) or its reversal. Setting it reopens a settled thread. */
  keep_out_of_older?: boolean;
  /** Settle the thread now, whatever the auto-settle setting says; clears any exemption. */
  settle?: boolean;
  /** Reopen a settled thread: back to the top of its list, with its inactivity clock started again. */
  move_out_of_older?: boolean;
  /**
   * The thread's own diff layout. Absent leaves it as it is; null resets the
   * thread to the client's default; a value remembers it for this thread only.
   */
  diff_layout?: DiffLayout | null;
  /** Snooze until this instant; absent leaves the snooze, null wakes the thread. */
  snoozed_until?: string | null;
  /** Snooze with no deadline (`true`) or clear an indefinite snooze (`false`). */
  snooze_indefinitely?: boolean;
  /** The client's clock when it computed `snoozed_until`; the daemon shifts the deadline by the clock difference. Absent keeps the deadline as sent. */
  snooze_client_now?: string;
  /** The thread's tags, replaced whole; absent leaves them, `[]` clears them. */
  tags?: string[];
  /** The thread's interaction mode (#111); absent leaves it, `default` resets it. */
  interaction_mode?: InteractionMode;
  /** Promote a side chat to a normal thread; clears its side chat marker. */
  promote_side_chat?: boolean;
}

export interface ThreadsArchiveParams {
  thread_id: ThreadId;
  /** The `last_seq` of the row archived from: the daemon refuses with a conflict
   * problem (subject `archive_new_activity`) when message or turn activity landed
   * after that row was drawn, so a stale list cannot bury an unseen reply.
   * Absent archives as it always has; an older daemon ignores the field. */
  seen_last_seq?: EventSeq;
}

/** The finished child threads archived in the same batch (#457), for naming the count. */
export interface ThreadsArchiveResult {
  archived_child_thread_ids?: ThreadId[];
}

export interface ThreadsArchivePreviewParams {
  thread_id: ThreadId;
}

/** Bring an archived thread back as idle; its worktree returns with the next message. Children archived with it return too; separately archived children stay. */
export interface ThreadsUnarchiveParams {
  thread_id: ThreadId;
  /** Archive Undo: restore this pre-archive `updated_at` so the thread keeps its exact place. */
  restore_updated_at?: string;
}

export interface ThreadsSendParams {
  thread_id: ThreadId;
  message: UserMessage;
  message_id?: MessageId | null;
  /** Interaction mode for this turn only (#111); absent uses the thread's mode. */
  interaction_mode?: InteractionMode;
  /** Structured Pal mentions for consulting Pals in a regular thread. */
  pal_mentions?: ThreadPalMention[];
  /** Optional consultation this message is replying to. */
  reply_to_consultation_id?: string | null;
}

export interface ThreadsSendResult {
  /** Nil when `queued`. */
  turn_id: TurnId;
  message_id: MessageId;
  /** The message waits in the thread's queue (a Coordinator's context is being refreshed) and starts the next turn by itself. */
  queued?: boolean;
  /** Consultation ids dispatched when the message tagged Pals in a regular thread. */
  pal_consultation_ids?: string[];
}

export interface ThreadsInterruptParams {
  thread_id: ThreadId;
}

/** `threads.interrupt`. `seen_through` is the newest event sequence the sender's view of the thread holds: a stop
 *  sent from a view older than the thread's latest session clear is refused with a conflict and stops nothing
 *  (#869). Leave it out when there is no view; the stop then acts as before. */
export interface ThreadsStopParams {
  thread_id: ThreadId;
  seen_through?: EventSeq;
}

/** `threads.account_wait.continue`: whether the thread was still waiting for its limit to reset. */
export interface ThreadsAccountWaitContinueResult {
  continued: boolean;
}

export interface TasksListParams {
  thread_id: ThreadId;
  include_completed?: boolean;
}

export interface TasksListResult {
  tasks: RuntimeTask[];
}

/** `thread_id` may be a subagent thread: the daemon then acts on its own task and ignores `task_id`. */
export interface TaskControlParams {
  thread_id: ThreadId;
  task_id?: string;
}

export interface ThreadsRegenerateTitleParams {
  thread_id: ThreadId;
}

export interface ThreadsCheckpointsParams {
  thread_id: ThreadId;
}

export interface ThreadsCheckpointsResult {
  checkpoints: Checkpoint[];
}

/** What a diff compares. Absent `source` keeps the legacy `turn_id` reading. */
export type DiffSource =
  | { kind: "thread" }
  | { kind: "turn"; turn_id: TurnId }
  | { kind: "uncommitted" }
  | { kind: "staged" }
  | { kind: "branch"; base?: string | null }
  | { kind: "commit"; commit: string };

export interface ThreadsDiffParams {
  thread_id: ThreadId;
  turn_id?: TurnId;
  source?: DiffSource;
  include_patch?: boolean;
  path?: string;
  /** One of the thread's additional Git folders (#997), for the commit source only. Needs `PROJECT_ROOTS_GIT_HISTORY_FEATURE`. */
  root_id?: string;
}

export interface GitLogParams {
  thread_id: ThreadId;
  limit?: number;
  offset?: number;
  all_branches?: boolean;
  query?: string;
  /** One of the thread's additional Git folders (#997) instead of its main checkout. Needs `PROJECT_ROOTS_GIT_HISTORY_FEATURE`. */
  root_id?: string;
}

export interface GitLogEntry {
  hash: string;
  author: string;
  date: string;
  subject: string;
  parents?: string[];
  refs?: string[];
  message?: string;
  lane?: number;
  incoming?: number[];
  through?: number[];
  outgoing?: number[];
  lane_count?: number;
  is_head?: boolean;
}

export interface GitLogResult {
  commits: GitLogEntry[];
  branch?: string | null;
  has_more?: boolean;
}

/** How a rewind treated the provider conversation, for honest labeling. */
export type RewindConversation = "forked" | "fresh-session" | "unchanged";

export interface ThreadsRevertParams {
  thread_id: ThreadId;
  turn_id: TurnId;
  /** Restore files to the checkpoint. False rewinds the conversation only. Absent restores files. */
  restore_files?: boolean;
}

export interface ThreadsRevertResult {
  commit: string;
  conversation_rewound: boolean;
  conversation?: RewindConversation;
  files_restored?: boolean;
  /** The rewound turn's original message, for returning it to the composer. */
  message?: UserMessage | null;
}

export interface ThreadsForkParams {
  side_chat?: boolean | null;
  thread_id: ThreadId;
  /** The settled turn to fork from; absent forks the whole thread through its last settled turn. */
  turn_id?: TurnId | null;
  environment: ForkEnvironment;
  /** Absent names the fork after the source. */
  title?: string | null;
  /** Absent inherits the source's mode, except a side chat defaults to `supervised`. */
  permission_mode?: PermissionMode | null;
  /** Repeating a call with the same id returns the fork it already made. */
  operation_id?: string | null;
}

export interface ThreadsForkResult {
  thread: Thread;
  conversation: ForkConversation;
}

export interface ThreadsRegenerateParams {
  thread_id: ThreadId;
}

export interface ThreadsRegenerateResult {
  turn_id: TurnId;
  message_id: MessageId;
  session_restarted: boolean;
}

export interface TerminalInfo {
  id: TerminalId;
  thread_id?: ThreadId | null;
  cwd: string;
  cols: number;
  rows: number;
  title: string;
  alive: boolean;
  exit_code?: number | null;
  created_at: DateTime;
}

export interface TerminalsCreateParams {
  terminal_id?: TerminalId;
  thread_id?: ThreadId;
  cwd?: string;
  cols?: number;
  rows?: number;
  command?: string[];
  /** One of the project's additional folders (#997): paths are relative to it. Needs `PROJECT_ROOTS_FILES_FEATURE`. */
  root_id?: ProjectRootId;
}

export interface TerminalsListParams {
  thread_id?: ThreadId;
}

export interface TerminalsListResult {
  terminals: TerminalInfo[];
}

export interface TerminalsInputParams {
  terminal_id: TerminalId;
  /** Raw bytes, base64. */
  data: string;
}

export interface TerminalsResizeParams {
  terminal_id: TerminalId;
  cols: number;
  rows: number;
}

export interface TerminalsCloseParams {
  terminal_id: TerminalId;
}

export interface CommandHistoryEntry {
  id: number;
  terminal_id: TerminalId;
  thread_id?: ThreadId | null;
  project_id?: ProjectId | null;
  project_name?: string | null;
  cwd: string;
  command: string;
  display_command: string;
  secret_like: boolean;
  exit_code?: number | null;
  started_at: DateTime;
  finished_at?: DateTime | null;
}

export interface TerminalsHistoryListParams {
  query?: string;
  thread_id?: ThreadId;
  project_id?: ProjectId;
  failures_only?: boolean;
  limit?: number;
}

export interface TerminalsHistoryListResult {
  entries: CommandHistoryEntry[];
  total: number;
  cap: number;
}

export interface TerminalsHistoryClearResult {
  cleared: number;
}

export interface TerminalsSubscribeParams {
  terminal_id: TerminalId;
  replay?: boolean;
}
/** This connection's visibility vote. Daemons with `terminal.visibility.v1`. */
export interface TerminalsVisibilityParams {
  visible: boolean;
}
export interface TerminalsVisibilityResult {
  /** Polling is paused because every open connection voted hidden. */
  paused: boolean;
}

/** `terminals.activity.set` (#655): whether this connection wants `terminal.activity` reports. Daemons with `terminals.activity.v1`. */
export interface TerminalsActivitySetParams {
  enabled: boolean;
}

export const TERMINALS_ACTIVITY_FEATURE = "terminals.activity.v1";

export interface TerminalOutputNotification {
  terminal_id: TerminalId;
  data: string;
  /** Retained scrollback sent on subscribe, not live output. Never answer queries in it. */
  replay?: boolean;
}

export interface TerminalExitedNotification {
  terminal_id: TerminalId;
  exit_code?: number | null;
}

export const TERMINAL_OUTPUT_NOTIFICATION = "terminal.output";
export const TERMINAL_EXITED_NOTIFICATION = "terminal.exited";

/** What a `terminal.activity` notification reports. It never carries output text. */
export type TerminalActivityKind = "output" | "command_finished" | "exited";

export interface TerminalActivityNotification {
  terminal_id: TerminalId;
  thread_id?: ThreadId | null;
  /** The program's name as the daemon knows it; a tab's own title wins. */
  title: string;
  kind: TerminalActivityKind;
  exit_code?: number | null;
  /** How long the finished command ran (`command_finished` only). */
  duration_ms?: number | null;
  /** Bytes written since the previous report (`output` only, at most once a second). */
  output_bytes?: number | null;
}

export const TERMINAL_ACTIVITY_NOTIFICATION = "terminal.activity";

/** `decision` is `#[serde(flatten)]`ed next to `approval_id`. */
export type ApprovalsRespondParams = {
  approval_id: ApprovalId;
} & ApprovalDecision;

export interface ApprovalsListParams {
  thread_id?: ThreadId;
}

export interface ApprovalsListResult {
  approvals: ApprovalRequest[];
}

export interface EventsSubscribeParams {
  thread_id?: ThreadId;
  /** Replay persisted events with `seq > after_seq` before going live. */
  after_seq?: EventSeq;
  /** Include large completed tool outputs; omitted keeps legacy full events. */
  include_tool_output?: boolean;
  /**
   * With `thread_id` and `after_seq`: when the thread has more than 128 events or 1 MiB of events after `after_seq`,
   * skip the replay and return `snapshot`, this `threads.get` page as of `head_seq`. Older daemons ignore it and replay.
   */
  gap_snapshot?: ThreadsGetParams;
  /**
   * Opt in to grouped live `tool_call_output_delta` notifications: overlapping subscriptions on the same
   * socket that also opt in receive one `event` notification with `additional_subscription_ids`. Omit for the
   * client default (opted in); pass false for one notification per subscription. Older daemons ignore it.
   */
  shared_live_tool_output_deltas?: boolean;
}

export interface EventsSubscribeResult {
  subscription_id: SubscriptionId;
  head_seq: EventSeq;
  /** Available on daemons that send events.ready after replay. */
  replay_ready?: boolean;
  /** Sent instead of a replay when `gap_snapshot` was asked for and the gap was too large. Live events follow `head_seq`. */
  snapshot?: ThreadsGetResult;
}

export interface EventsReadyNotification {
  subscription_id: SubscriptionId;
  head_seq: EventSeq;
}

export interface EventsUnsubscribeParams {
  subscription_id: SubscriptionId;
}

export interface EventsRangeParams {
  thread_id: ThreadId;
  after_seq?: EventSeq;
  limit?: number;
}

export interface EventsRangeResult {
  events: ThreadEvent[];
  has_more: boolean;
}

// ---- settings, usage, git, github ----

export interface ProviderSettings {
  accounts?: Record<string, ProviderAccount>;
  default_account?: string | null;
  project_accounts?: Record<string, string>;
  binary?: string | null;
  model?: string | null;
  env: Record<string, string>;
  /** OMP profile overrides keyed by registered project path. */
  project_profiles?: Record<string, string>;
  /** "Compact idle threads" per account, keyed by instance (`default` is the harness's own sign-in). Absent: the global choice. */
  idle_compaction?: Record<string, IdleCompaction>;
  /** Opt in to lending this provider's sign-ins to other machines in the network. */
  allow_lending?: boolean;
  /** The user's declaration of image support per model selector, overriding the harness report. */
  model_image_input?: Record<string, boolean>;
  /** The user's declaration of audio support per model selector, overriding the harness report. */
  model_audio_input?: Record<string, boolean>;
}

/** When Koko compacts a long thread left idle. */
export type IdleCompaction = "when_you_return" | "before_cache_expires" | "never";

/** Compaction for every harness, mapped to each harness's own setting at launch. */
export interface CompactionSettings {
  /** What happens to a long idle thread. Accounts can override it. */
  idle: IdleCompaction;
  /** Context size at which each agent compacts on its own (100 000-1 000 000). An agent absent here keeps its default. */
  auto_compact_tokens?: Partial<Record<ProviderKind, number>>;
  /** Labs: harnesses whose threads prepare a compacted copy in the background and switch to it between turns. Off when absent. */
  background?: ProviderKind[];
  /** When a background copy starts, in percent of the compaction limit (50-95). Absent: 75. */
  background_start_percent?: number;
}

/** Why Koko threw a background compaction copy away. */
export type BackgroundCompactionDiscard =
  | "stale"
  | "session_changed"
  | "reverted"
  | "cleared"
  | "attachment"
  | "tail_too_large"
  | "validation_failed"
  | "failed"
  | "setting_off"
  | "superseded"
  | "shutdown"

/** Limits on what the daemon keeps alive after work finishes. Minutes; 0 turns a limit off. */
export interface BackgroundSettings {
  session_idle_minutes: number;
  max_idle_sessions: number;
  terminal_idle_minutes: number;
  daemon_idle_exit_minutes: number;
  /** On battery, idle agents are released after a minute and automatic harness updates wait. */
  save_power_on_battery: boolean;
  /** Keep this computer awake while agents run. Spends battery; sleep you ask for still works. */
  keep_awake_while_working: boolean;
  /** Start a new local chat's provider session while its first message is written; adopted only when the first turn starts exactly as predicted. */
  prewarm_first_turn: boolean;
}

/** How paired devices reach this machine over Tailscale. */
export type TailscaleAccessMode = "magic_dns_https" | "magic_dns_ws" | "tailscale_ip_ws";

/** Extra listeners besides loopback, so paired phones can reach the daemon after a restart. */
export interface AccessSettings {
  tailscale: boolean;
  tailscale_mode?: TailscaleAccessMode;
  tailscale_serve_port?: number | null;
}

/** `stable` gets a version once it has shipped on `dev`; `dev` gets every `vX.Y.Z-dev.N` prerelease first. Never a downgrade. */
export type UpdateTrack = "stable" | "dev";

/** When an idle thread settles. Archiving always settles one; the end of a turn never does. */
export type SettleAfter = "never" | "thirty_minutes" | "two_hours" | "one_day";

/** The folders "Clean build output" looks for when a project names none. */
export const DEFAULT_BUILD_OUTPUT_FOLDERS = ["target", "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", "dist", "build", "DerivedData", ".build"] as const;

/** A project's cleanup when its threads settle (`Settings.thread_cleanup`). Everything is off by default. */
export interface ThreadCleanupSettings {
  /** This project's auto-settle time, overriding `Settings.older_after`. Absent: inherit it. */
  older_after?: OlderAfter;
  settle_after?: SettleAfter;
  /** Stop the processes and ports a thread started once it settles. */
  stop_on_settle?: boolean;
  /** Remove a thread's worktree build output once it settles. Only git-ignored folders are removed. */
  clean_on_settle?: boolean;
  /** Remove a thread's worktree build output when it is archived. */
  clean_on_archive?: boolean;
  /** Folder names to clean; empty or absent: `DEFAULT_BUILD_OUTPUT_FOLDERS`. Only git-ignored folders are removed. */
  build_output_folders?: string[];
}

export type SettledReason = "archived" | "idle";
/** `environment`: processes carry their thread's marker (Linux, macOS). `unavailable`: this OS can't tell (Windows). */
export type ProcessAttribution = "environment" | "unavailable";

export interface ThreadProcess {
  pid: number;
  name: string;
  command?: string;
  cwd?: string;
  ports?: number[];
  /** Processes below it that stop with it. */
  children: number;
}

export interface ThreadCleanup {
  thread_id: ThreadId;
  settled?: SettledReason;
  attribution: ProcessAttribution;
  processes: ThreadProcess[];
  /** The harness can run commands where Koko can't see them (Codex's sandbox outside Full access). */
  may_miss: boolean;
}

export interface CleanupThreadStopResult {
  stopped: number[];
  skipped?: { pid: number; reason: string }[];
  cleanup: ThreadCleanup;
}

export interface CleanupWorktree {
  path: string;
  branch?: string;
  thread_id?: ThreadId;
  thread_title?: string;
  settled?: SettledReason;
}

export interface BuildOutputFolder {
  path: string;
  bytes: number;
}

export interface CleanupWorktreeUsage {
  path: string;
  total_bytes: number;
  build_output_bytes: number;
  folders?: BuildOutputFolder[];
  measured_at: string;
}

export type CleanSkipReason = "tracked" | "not_ignored" | "in_use" | "unchecked" | "failed";

export interface CleanupWorktreeCleanResult {
  path: string;
  removed: BuildOutputFolder[];
  skipped?: { path: string; reason: CleanSkipReason; detail?: string }[];
  /** How much smaller the worktree is, measured after. */
  freed_bytes: number;
  /** Free space the volume gained meanwhile, when the system reports it. */
  volume_freed_bytes?: number;
  /** APFS snapshots can keep removed blocks in use until they expire. */
  snapshots_may_hold?: boolean;
  usage: CleanupWorktreeUsage;
}

export interface Settings {
  /** Account names, colours, defaults and offer answers shared by every machine. Absent from a daemon without `accounts.shared.v1`. */
  accounts_shared?: AccountsShared;
  /** Machine-local Coordinator MCP allowlist. All servers default to off. */
  coordinator_mcp_servers?: Partial<Record<ProviderKind, string[]>>;
  default_provider: ProviderKind;
  /** Providers disabled for new work on this machine. Absent on older daemons. */
  disabled_providers?: ProviderKind[];
  default_permission_mode: PermissionMode;
  worktrees_default: boolean;
  /** Fetch a new worktree's base branch first and start from the newest remote commit when the local base is only behind. Absent from an older daemon (on). */
  fetch_base_branch?: boolean;
  automatic_worktree_cleanup?: boolean;
  generate_titles: boolean;
  title_provider?: ProviderKind | null;
  providers: Partial<Record<ProviderKind, ProviderSettings>>;
  notifications: boolean;
  /** Skip finished-turn alerts, keep approvals, questions, and failures. Absent from an older daemon (off). */
  notifications_needs_you_only?: boolean;
  /** Terminal command finished/failed alerts, independent of `notifications`. Absent from an older daemon (on). */
  terminal_notifications?: boolean;
  auto_update_harnesses: boolean;
  /** Ask each harness's release feed once a day whether a newer version is out. Absent from older daemons (which never check). */
  check_harness_versions?: boolean;
  auto_update_daemon: boolean;
  /** Which releases the desktop app and a self-updating daemon move to. Absent from a daemon older than update tracks (Stable). */
  update_track?: UpdateTrack;
  background: BackgroundSettings;
  access: AccessSettings;
  computer_use: ComputerUseSettings;
  /** Absent from daemons without browser use. */
  browser_use?: BrowserUseSettings;
  /** An experiment: what agents learn in a project, shared with every agent there. Absent from daemons without it. */
  project_memory?: ProjectMemorySettings;
  /** Antigravity's link to Koko's tools. Absent from older daemons (off). */
  antigravity?: AntigravitySettings;
  /** Limits on agents delegating work to other agents. */
  orchestration: OrchestrationSettings;
  /** Give new agent sessions a short guide to Koko. Defaults to on. */
  tell_agents_about_koko: boolean;
  /** Whether an agent's question may carry a default and a wait, and the longest wait. */
  ask_deadlines?: AskDeadlineSettings;
  /** Folders outside a project the user allowed Preview to serve files from. */
  preview_allowed_folders?: string[];
  /** Joining and staying joined to the machine network. Absent from a daemon older than the network. */
  network?: NetworkSettings;
  /** When long threads are compacted. Absent from a daemon older than 0.24 (When you return, harness thresholds). */
  compaction?: CompactionSettings;
  /** "Auto-settle inactive threads". Absent from a daemon older than 0.25 (no Settled group). */
  older_after?: OlderAfter;
  /** "Archive settled threads". Absent: never, settled threads stay settled. */
  archive_settled_after?: ArchiveSettledAfter;
  /** How long an ACP agent may go without turn progress before its turn fails as stopped
   * responding. Absent: each agent's own default bound. Applies to new turns only. */
  acp_idle_limit?: AcpIdleLimit;
  /** What happens when a thread settles, by project id. Absent: everything off. */
  thread_cleanup?: Record<string, ThreadCleanupSettings>;
  /** Per-model prices and model mappings for usage cost totals. Absent: agent-reported costs only. */
  usage?: UsageSettings;
  /** How generated commit messages and pull request text are written. Absent from an older daemon (repository conventions). */
  source_control?: SourceControlSettings;
}

/** Which voice generated source-control text follows. */
export type WritingStyle = "repository" | "conventional" | "custom";

/** The writing style for generated commit messages and pull request text: wording only, never the format. */
export interface SourceControlSettings {
  writing_style: WritingStyle;
  /** The user's own style instructions for `custom`, kept across style switches. At most 2000 characters reach a prompt. */
  custom_writing_style?: string;
}

/** A custom price for one model, USD per million tokens. */
export interface ModelPrice {
  model: string;
  input_per_million: number;
  output_per_million: number;
  /** Absent: cache reads price at the input price. */
  cache_read_per_million?: number;
  /** Absent: cache writes price at the input price. */
  cache_write_per_million?: number;
  /** Absent: one-hour writes price at the cache-write price. */
  cache_write_1h_per_million?: number;
}

/** Count one model id's usage toward another model's totals. */
export interface ModelMapping {
  from: string;
  to: string;
}

export interface UsageSettings {
  untracked_providers?: ProviderKind[];
  model_prices?: ModelPrice[];
  model_mappings?: ModelMapping[];
}

/** How long a top-level thread goes without a turn before it auto-settles. */
export type OlderAfter = "never" | "thirty_minutes" | "two_hours" | "one_day" | "three_days" | "seven_days" | "thirty_days";

/** How long a settled thread stays settled before it archives on its own. */
export type ArchiveSettledAfter = "never" | "seven_days" | "thirty_days" | "ninety_days";

/** The ACP idle-progress watchdog bound: each agent's own default, a fixed number of
 * minutes without progress, or off (a wedged agent then holds its turn until stopped). */
export type AcpIdleLimit =
  | "provider_default"
  | "five_minutes"
  | "ten_minutes"
  | "fifteen_minutes"
  | "twenty_minutes"
  | "thirty_minutes"
  | "sixty_minutes"
  | "two_hours"
  | "off";

/** Limits for `koko_agent_delegate`, read each time an agent delegates. */
export interface OrchestrationSettings {
  /** Most delegated children one thread may have running at once (1-16). */
  max_active_children: number;
  /** The same limit when the delegating thread is a project's Coordinator (1-16). */
  lead_max_children: number;
  /** Deepest chain of delegation; 1 means only top-level threads delegate (1-4). */
  max_depth: number;
  /** The harness, model and effort a Coordinator uses for each kind of work when it does not ask for another. Absent from older daemons. */
  role_defaults?: RoleDefaults;
  /** How freely the Coordinator acts. Absent from older daemons (`propose_large`). */
  lead_autonomy?: LeadAutonomy;
  /** Where the Coordinator's children work when it does not say. Absent from older daemons (`shared`). */
  lead_workspace?: DelegationWorkspace;
  /** Push and open pull requests without asking. Merging a pull request always asks. */
  lead_push_without_asking?: boolean;
  /** Refresh the Coordinator's context once it passes this many tokens; 0 is off. Absent from older daemons (200 000). */
  rotation_budget_tokens?: number;
}

/** How freely a Coordinator acts before asking the user. */
export type LeadAutonomy = "act" | "propose_large" | "propose_first";

/** The roles with a configurable default (`general` has none). */
export type CoordinatorRole = Exclude<DelegationRole, "general">;

/** The harness, model and effort used for one kind of delegated work. An unset field follows the delegating thread. */
export interface RoleDefault {
  provider?: ProviderInstance | null;
  model?: string | null;
  effort?: string | null;
}

export type RoleDefaults = Partial<Record<CoordinatorRole, RoleDefault>>;

/** A project's overrides of the Coordinator settings. Absent fields fall back to `OrchestrationSettings`; `role_defaults` replaces the global entry of each role it lists. */
export interface CoordinatorOverrides {
  role_defaults?: RoleDefaults;
  lead_autonomy?: LeadAutonomy | null;
  lead_workspace?: DelegationWorkspace | null;
  lead_push_without_asking?: boolean | null;
  /** Most delegated children the Coordinator may have running (1-16). */
  lead_max_children?: number | null;
  /** Context refresh budget for this project's Coordinator; 0 is off. */
  rotation_budget_tokens?: number | null;
}

/** The Coordinator settings in force for one project. */
export interface EffectiveCoordinatorSettings {
  role_defaults: RoleDefaults;
  lead_autonomy: LeadAutonomy;
  lead_workspace: DelegationWorkspace;
  lead_push_without_asking: boolean;
  lead_max_children: number;
  /** 0 when context refresh is off. Absent from older daemons. */
  rotation_budget_tokens?: number;
}

/** Whether an agent may ask to use the real cursor and focus. */
export type ComputerForeground = "ask" | "never";

/** A program that reads and drives apps for the computer tools. */
export type ComputerDriver = "cua_driver" | "agent_desktop";

/** Agents drive apps through a separately installed program: CuaDriver or agent-desktop on macOS, agent-desktop on Windows and Linux. Codex keeps its own plugin where it has one. */
export interface ComputerUseSettings {
  enabled: boolean;
  foreground: ComputerForeground;
  /** Draw CuaDriver's agent cursor where agents act. Off by default; it uses much more memory. */
  show_cursor?: boolean;
  /** Apps agents may use in the background without asking. */
  always_allowed_apps?: string[];
  /** Unset means the OS default (CuaDriver on macOS, agent-desktop elsewhere). Per machine. */
  driver?: ComputerDriver | null;
}

/** Agents open and use web pages in a private browser Koko runs, one per chat. */
export interface BrowserUseSettings {
  enabled: boolean;
  /** Sites agents may open without asking: `example.com`, `*.example.com`, or `localhost` for this machine's own pages. */
  allowed_sites?: string[];
  /** Sites, with their subdomains, no page may open or load from. */
  blocked_sites?: string[];
}

export interface ProjectMemorySettings {
  enabled: boolean;
}

export type BrowserInstall = "unsupported" | "missing" | "installing" | "installed" | "failed";

/** The browser agents use on a machine: Koko's own pinned headless Chrome, never the user's. */
export interface BrowserStatus {
  enabled: boolean;
  install: BrowserInstall;
  /** While installing: how much of the download arrived, from 0 to 100. */
  progress?: number | null;
  /** Why the last install failed. */
  error?: string | null;
  /** The pinned Chrome for Testing version. */
  version: string;
  /** Size of its download in bytes. */
  download_bytes: number;
  /** Agents can use the browser tools now. */
  ready: boolean;
  /** Chats that have a browser open. */
  open_chats: number;
}

export interface BrowserSetupParams {
  action: "install";
}

export interface BrowserTab {
  id: number;
  url: string;
  title: string;
  loading: boolean;
}

/** A question the page put up, which stops it until someone answers. */
export interface BrowserDialog {
  /** `confirm` or `prompt`. */
  kind: string;
  message: string;
}

/** A chat's browser as a live view shows it. Transient: never stored in the transcript. */
export interface BrowserView {
  /** Changes whenever anything here does. */
  rev: number;
  tabs: BrowserTab[];
  /** The tab in front. */
  active?: number | null;
  driver: "agent" | "user";
  /** An agent's call is running now. */
  busy: boolean;
  /** The user pressed Stop: the agent may not use the browser until their next message. */
  stopped: boolean;
  /** What the agent wants the user to do in the browser themselves. */
  hand_over?: string | null;
  /** The agent's latest step, e.g. `Pressed “Search”`. */
  action?: string | null;
  /** Where that step acted, from 0 to 1 across and down the page. */
  point?: [number, number] | null;
  /** The tab's page size in CSS pixels. */
  width: number;
  height: number;
  /** Drawn as a phone or tablet with touch. */
  touch: boolean;
  can_go_back: boolean;
  can_go_forward: boolean;
  /** Why the tab in front shows no page. */
  problem?: string | null;
  dialog?: BrowserDialog | null;
  /** What the text box in focus takes, so a phone can bring up the right keyboard. */
  typing?: "text" | "secret" | null;
}

export interface BrowserPicture {
  seq: number;
  media_type: string;
  data: string;
  captured_at: string;
}

export interface BrowserFrameParams {
  thread_id: ThreadId;
  /** Return a picture only if it is newer than this `seq`. */
  after?: number | null;
  /** The `rev` the caller has. */
  rev?: number | null;
  /** Hold the answer up to this long (10 s at most) until there is something newer. */
  wait_ms?: number | null;
  /** Longest edge of the picture in pixels, 0 for no pictures. */
  edge?: number | null;
}

export interface BrowserFrameResult {
  /** Absent when the chat has no browser open. */
  view?: BrowserView | null;
  picture?: BrowserPicture | null;
}

/** What a person does with a chat's browser from the live view. */
export type BrowserCommand =
  | { type: "take" | "release" | "stop" | "close" | "new_tab" | "back" | "forward" | "reload" }
  | { type: "tab" | "close_tab"; id: number }
  | { type: "go"; url: string }
  | { type: "dialog"; accept: boolean; text?: string | null };

export interface BrowserCommandParams {
  thread_id: ThreadId;
  command: BrowserCommand;
}

/** One gesture of a person who has control. Places go from 0 to 1 across and down the picture. */
export type BrowserInput =
  | { type: "pointer"; phase: "move" | "down" | "up"; x: number; y: number; button?: "left" | "right" | "middle"; count?: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "text"; text: string }
  /** A key or chord by name, e.g. `Enter` or `shift+Tab`. */
  | { type: "key"; key: string };

export interface BrowserInputParams {
  thread_id: ThreadId;
  events: BrowserInput[];
}

/** One `koko` entry in this machine's `agy` MCP servers, managed through `agy mcp`. */
export interface AntigravitySettings {
  koko_tools: boolean;
}

export type ComputerPermission = "granted" | "missing" | "unknown";

export interface ComputerCheck {
  name: string;
  ok: boolean;
  message: string;
  fix?: string | null;
}

export interface ComputerStatus {
  supported: boolean;
  enabled: boolean;
  installed: boolean;
  app_path?: string | null;
  version?: string | null;
  required_version: string;
  signed: boolean;
  accessibility: ComputerPermission;
  screen_recording: ComputerPermission;
  ready: boolean;
  checks: ComputerCheck[];
  /** `macos`, `windows` or `linux`. */
  platform?: string | null;
  /** The driver in use here (the setting, or the OS default). */
  driver?: ComputerDriver | null;
  /** The drivers this machine can use, the default first. */
  drivers?: ComputerDriver[];
  /** macOS with agent-desktop: the app System Settings lists for the grants. */
  permission_holder?: string | null;
  /** Linux: the display session, e.g. `wayland (GNOME)`. */
  session?: string | null;
}

/** What an agent last saw while using an app. Transient: never stored in the transcript. */
export interface ComputerFrame {
  seq: number;
  window_id: number;
  app: string;
  title?: string | null;
  /** The step that led to this frame, e.g. `Pressed “Equals”`. */
  action?: string | null;
  /** Where that step acted, from 0 to 1 across and down the picture. */
  point?: [number, number] | null;
  media_type: string;
  data: string;
  width: number;
  height: number;
  captured_at: string;
}

export interface ComputerFrameParams {
  thread_id: ThreadId;
  after?: number | null;
}

export interface ComputerFrameResult {
  frame?: ComputerFrame | null;
  /** Pictures are off for now, and why (e.g. screenshot consent declined on Wayland). */
  paused?: string | null;
}

// ---- remote control (`crates/koko-protocol/src/screen.rs`) ----

/** What this device may do with a computer's screen right now. */
export type ScreenAccess = "own" | "allowed" | "ask" | "refused";
export type ScreenEnd = "left" | "stopped" | "denied" | "unanswered" | "lost" | "idle" | "revoked" | "failed";

/** A device that asked for this computer's screen, as the computer's own settings list it. */
export interface ScreenDevice {
  id: string;
  name: string;
  /** It connects without being asked about. */
  always: boolean;
  last_at: string;
}

export interface ScreenVisit {
  name: string;
  started_at: string;
  ended_at: string;
  control: boolean;
  ended: ScreenEnd;
}

/** The connection there is now. A computer has one at a time. */
export interface ScreenSession {
  id: string;
  name: string;
  state: "asking" | "live";
  /** The device can use the mouse and keyboard. */
  control: boolean;
  started_at: string;
  yours: boolean;
}

export interface ScreenStatus {
  supported: boolean;
  enabled: boolean;
  access: ScreenAccess;
  /** Why this device cannot connect, or why this computer cannot be controlled, in one sentence. */
  reason?: string | null;
  watch_only: boolean;
  /** Devices reaching the computer through another one, or over a network without encryption, may connect. */
  open_routes: boolean;
  screen_recording: ComputerPermission;
  accessibility: ComputerPermission;
  /** `macos`, `windows` or `linux`. */
  platform: string;
  session?: ScreenSession | null;
  /** For the computer's own desktop app only. */
  devices?: ScreenDevice[];
  /** For the computer's own desktop app only, newest first. */
  visits?: ScreenVisit[];
}

export interface ScreenAllowParams {
  enabled?: boolean;
  watch_only?: boolean;
  open_routes?: boolean;
  /** Ask about this device again from now on. */
  forget?: string;
}

export type ScreenAnswer = "once" | "always" | "deny";

export interface ScreenDisplay {
  id: number;
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

/** `auto` follows the connection; `sharp` is full detail however long it takes; `light` is small and few. */
export type ScreenQuality = "auto" | "sharp" | "light";

export interface ScreenFrameParams {
  session_id: string;
  /** The last picture this device has. Left out, the whole screen is sent. */
  after?: number | null;
  display?: number | null;
  /** The room for the picture, in this device's pixels. */
  width: number;
  height: number;
  quality?: ScreenQuality;
}

export interface ScreenTile {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Base64 JPEG. */
  data: string;
}

export type ScreenPointerShape =
  | "arrow" | "text" | "hand" | "cross" | "move" | "resize_left_right" | "resize_up_down" | "wait" | "blocked" | "hidden" | "other";

/** Where the pointer is on the picture's display, from 0 to 1 each way. */
export interface ScreenPointer {
  x: number;
  y: number;
  shape: ScreenPointerShape;
}

export interface ScreenPicture {
  seq: number;
  display: number;
  width: number;
  height: number;
  /** The tiles are the whole picture: drop what was there. */
  whole: boolean;
  tiles: ScreenTile[];
}

export interface ScreenFrameResult {
  /** Absent once the connection has ended. */
  state?: "asking" | "live" | null;
  ended?: ScreenEnd | null;
  control: boolean;
  displays?: ScreenDisplay[];
  picture?: ScreenPicture | null;
  pointer?: ScreenPointer | null;
  /** The computer shows its lock or permission screen, which Koko can't see. */
  covered?: boolean;
  problem?: string | null;
}

export type ScreenButton = "left" | "middle" | "right";
export type ScreenModifier = "ctrl" | "alt" | "shift" | "meta";

/** One thing a person did. Places are on the display being shown, from 0 to 1 each way. */
export type ScreenInput =
  | { type: "move"; x: number; y: number }
  | { type: "press"; x: number; y: number; button?: ScreenButton; count?: number; modifiers?: ScreenModifier[] }
  | { type: "release"; x: number; y: number; button?: ScreenButton }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number; modifiers?: ScreenModifier[] }
  | { type: "key"; key: string; modifiers?: ScreenModifier[] }
  | { type: "text"; text: string };

export type ComputerSetupAction = "install" | "grant_permissions";

export interface ComputerSetupParams {
  action: ComputerSetupAction;
}

export type CursorAccount = "signed_in" | "signed_out" | "api_key" | "unknown";

/** The Cursor SDK on the daemon machine, set up from Settings or `koko cursor`. */
export interface CursorSetupStatus {
  /** The exact `@cursor/sdk` version this daemon installs and requires. */
  sdk_version: string;
  installed: boolean;
  /** An earlier Koko release's SDK, set up here while `sdk_version` is not: setup is an update. */
  previous_version?: string | null;
  /** The Node.js version the SDK runs on, e.g. `v24.1.0`. */
  node_version?: string | null;
  /** What to fix on the machine before installing, e.g. a missing Node.js. */
  problem?: string | null;
  account: CursorAccount;
  email?: string | null;
  /** An install is running in the background. */
  installing: boolean;
  /** A browser sign-in is waiting for the user. */
  signing_in: boolean;
  /** What the pending sign-in is doing, in plain words. Absent when none runs. */
  progress_message?: string | null;
  /** The page that completes the pending sign-in. */
  login_url?: string | null;
  /** Why the last install or sign-in failed. */
  error?: string | null;
}

export type CursorSetupAction = "install" | "sign_in" | "cancel_sign_in" | "sign_out";

export interface CursorSetupParams {
  action: CursorSetupAction;
}

/** What agents learned about using one app, shown to later sessions. */
export interface ComputerNote {
  /** The app id, under its old name. */
  bundle_id: string;
  /** macOS bundle id, Windows lowercase exe name (`code.exe`), Linux desktop-entry id. */
  app_id?: string;
  app: string;
  text: string;
  updated_at: string;
}

export interface ComputerNotesResult {
  notes: ComputerNote[];
}

export interface ComputerNoteSetParams {
  bundle_id: string;
  /** The whole note. Empty deletes it. */
  text: string;
  /** The app's display name, for a note that does not exist yet. */
  app?: string | null;
}

/** Where `secrets.target` and `secrets.store` look. Pass exactly one. */
export interface SecretsWorkspace {
  thread_id?: string | null;
  project_id?: string | null;
}

export interface SecretsTargetParams extends SecretsWorkspace {
  env_key: string;
  /** Env file relative to the workspace. Default `.env`. */
  file?: string | null;
}

/** What storing into a file would do, checked without a value. */
export interface SecretsTargetResult {
  file: string;
  /** The key is already in the file; storing replaces it. */
  replaces: boolean;
  /** Git ignores the file (true outside a repository). */
  ignored: boolean;
  /** Git tracks the file, so it can never take a secret. */
  tracked: boolean;
  /** The file already exists. */
  exists: boolean;
}

export interface SecretsStoreParams extends SecretsWorkspace {
  env_key: string;
  /** The secret. Written to the file and never stored, traced or returned. */
  value: string;
  file?: string | null;
  /** Add the file to the `.gitignore` beside it first, when git does not ignore it yet. */
  add_to_gitignore?: boolean;
}

export interface SecretsStoreResult {
  env_key: string;
  file: string;
  replaced: boolean;
  gitignore_updated: boolean;
}

/** Add a secret typed into the masked prompt: same target checks as the agent path, no `.gitignore` offer. */
export interface SecretsAddParams extends SecretsWorkspace {
  /** Capital letters, digits, and underscores, not starting with a digit. */
  env_key: string;
  /** The secret. Written to the file and never stored, traced or returned. */
  value: string;
  /** Env file relative to the workspace. Default `.env`. Must be git-ignored. */
  file?: string | null;
}

export interface SecretsAddResult {
  env_key: string;
  file: string;
  replaced: boolean;
}

/** A shared default this machine can't follow (0.27.2): it has no login for that account, or runs another one by
 *  choice. Its new threads run on `running_on` until it can. */
export interface UnfollowedDefault {
  kind: ProviderKind;
  key: string;
  running_on: string;
  has_account: boolean;
}

export interface SettingsUpdateParams {
  settings: Settings;
  /** The document `settings` was edited from (0.27.2): account fields left as they were in it keep the daemon's
   *  current value, so a default or name another machine shared meanwhile is never undone. Older daemons ignore it. */
  base?: Settings;
}

/** `project` groups by project name; `hour` (`00`–`23`) and `day_hour` (`YYYY-MM-DDTHH`) are in the asker's time
 *  (`utc_offset_minutes`), and turns from machines that kept no hour read `unknown`. */
export type UsageGroup = "provider" | "model" | "day" | "thread" | "project" | "hour" | "day_hour";

export interface UsageSummaryParams {
  since?: DateTime;
  group_by?: UsageGroup;
  /** Return one row per (group key, provider). Older daemons ignore this option. */
  split_by_provider?: boolean;
  /** Request API-equivalent estimates for usage with no meaningful charge reported. */
  api_equivalent?: boolean;
  /** Aggregate every reachable machine; unreachable ones contribute their last snapshot, named stale in `machines`. */
  pooled?: boolean;
  /** Minutes east of UTC for the `hour` and `day_hour` groups. Older daemons ignore it. */
  utc_offset_minutes?: number;
}

export interface UsageRow {
  key: string;
  /** Only on individual rows when split_by_provider is enabled, never on the total. */
  provider?: ProviderKind;
  turns: number;
  /** Turns that reported no tokens and no cost: their usage is unknown, not zero. */
  unmeasured_turns?: number;
  /** Turns that ended early or were refused: recorded tokens are partial. */
  partial_turns?: number;
  usage: Usage;
  cost_usd: number;
  /** Some cost was estimated from custom or built-in rates rather than reported by an agent. */
  cost_estimated?: boolean;
  /** Tokens with neither a reported cost nor a known rate: cost understates this row. */
  unpriced?: boolean;
  /** What cache reads saved against the full input price. Absent when no priced turn read the cache. */
  cache_saved_usd?: number;
}

/** One machine's part in a pooled usage answer. */
export interface MachineUsageStatus {
  machine_id: string;
  name: string;
  reachable: boolean;
  updated_at?: string;
  stale?: boolean;
  /** This machine's turns left out of the pooled figures as unreadable. */
  unreadable_turns?: number;
}

export interface UsageSummaryResult {
  rows: UsageRow[];
  total: UsageRow;
  /** Turns left out of every figure because this build cannot read them. Totals may be low. */
  unreadable_turns?: number;
  machines?: MachineUsageStatus[];
}

export interface UsageLimitsParams {
  untracked_providers?: ProviderKind[];
  /** Answer from the daemon's cache now; stale providers re-read in the background and arrive as `usage.limits.changed`. */
  cached?: boolean;
  /** Re-read every provider now, even if fresh. */
  refresh?: boolean;
  /** Also read these accounts (the composer's thread account). */
  instances?: ProviderInstance[];
  /** Also read every named account. */
  all_accounts?: boolean;
  /** Pool the same account across machines into one entry with the freshest windows. */
  pooled?: boolean;
}
/** Where a provider's current limits came from. */
export type LimitsSource = "live" | "session" | "stored" | "quota_source";

/** Banked reset credits a provider reports for an account. */
export interface ResetCredits {
  available: number;
  redeemable?: boolean;
}
/** Why a provider's live read did not update its limits. */
/**
 * Why a provider's live read left its limits as they were. `signed_out` (the provider itself has no login)
 * is newer than the others: older daemons never send it, and a client that doesn't know it shows no reason.
 */
export type LimitsStale = "login_refresh" | "throttled" | "unavailable" | "signed_out" | "from_last_run" | "network_edge";
export interface ProviderLimits {
  provider: ProviderKind;
  limits: NonNullable<ProviderUsage["limits"]>;
  /** When these values were observed (ISO). Absent from older daemons. */
  updated_at?: string;
  source?: LimitsSource;
  /** Plan name when the provider reports one, e.g. "Pro+". */
  plan?: string;
  /** Why the last live read left these values as they were. Absent while reads succeed. */
  stale?: LimitsStale;
  /** While reads are throttled: when the next one may run (ISO). */
  retry_at?: string;
  /** Set on per-account entries; unset on the global default per kind. */
  instance?: string;
  /** The account across machines, `<kind>:<email>` lowercase, when known. */
  account_key?: string;
  machine_id?: string;
  machine_name?: string;
  /** Machines whose readings pooled into this entry, freshest first. */
  pooled_from?: string[];
  reset_credits?: ResetCredits;
}

/** The health of one configured HTTP quota source. */
export interface QuotaSourceStatus {
  id: string;
  name: string;
  provider: ProviderKind;
  instance?: string;
  ok: boolean;
  error?: string;
  updated_at?: string;
}

export interface UsageLimitsResult {
  providers: ProviderLimits[];
  /** Providers with a live read in flight. */
  refreshing?: ProviderKind[];
  /** Per-account entries (`instance` set). Absent from older daemons. */
  accounts?: ProviderLimits[];
  machines?: MachineUsageStatus[];
  quota_sources?: QuotaSourceStatus[];
  /** Capacity across accounts and when it returns. Absent from older daemons. */
  forecast?: QuotaForecast;
}

/** Accounts pooled by comparable window, and when their capacity returns. */
export interface QuotaForecast {
  pools: QuotaPool[];
  /** Long windows resetting within 24h with 10+ points projected unused, soonest first, at most three. */
  use_before_reset?: UseBeforeReset[];
  /** Per provider with a cycle window: the cycle pool with the most left. */
  headlines?: QuotaHeadline[];
  /** Providers whose model-scoped readings differ from their all-models ones. */
  split_views?: ProviderKind[];
}

/** A provider's cycle pool with the most left. All-models cycles compete first. */
export interface QuotaHeadline {
  provider: ProviderKind;
  window: string;
  window_minutes: number;
  scope?: string;
  remaining_percent: number;
  estimated: boolean;
  accounts: number;
  pools_compared: number;
  waves?: RecoveryWave[];
}

/** How a pool member's capacity weight is known. */
export type QuotaCapacity = "measured" | "plan" | "assumed";

export interface QuotaPool {
  provider: ProviderKind;
  window: string;
  window_minutes: number;
  /** The model or model group the window covers; absent for all models. */
  scope?: string;
  /** Six hours or shorter. */
  short: boolean;
  /** Capacity-weighted share left, 0–100. */
  remaining_percent: number;
  /** Some weight is an estimate: never show the level as exact. */
  estimated: boolean;
  members: QuotaPoolMember[];
  waves?: RecoveryWave[];
  unlock?: QuotaUnlock;
}

export interface QuotaPoolMember {
  instance?: string;
  account_key?: string;
  machine_name?: string;
  used_percent: number;
  resets_at?: number;
  /** Share of the pool's capacity, 0–1. */
  share: number;
  capacity: QuotaCapacity;
  /** Spent: it comes back at its reset, not by retrying. */
  exhausted: boolean;
}

export interface RecoveryWave {
  /** Unix seconds. */
  at: number;
  accounts: string[];
  remaining_before: number;
  remaining_after: number;
}

export interface QuotaUnlock {
  at: number;
  remaining_after: number;
  cycle_window: string;
  cycle_remaining: number;
}

export interface UseBeforeReset {
  provider: ProviderKind;
  instance?: string;
  account_key?: string;
  window: string;
  resets_at: number;
  unused_percent: number;
}

/** One configured HTTP quota source. The bearer is never returned. */
export interface QuotaSourceView {
  id: string;
  name: string;
  url: string;
  provider: ProviderKind;
  instance?: string;
  has_bearer?: boolean;
}

export interface QuotaSourcesResult {
  sources: QuotaSourceView[];
  status?: QuotaSourceStatus[];
}

export interface QuotaSourceInput {
  id?: string;
  name: string;
  url: string;
  provider: ProviderKind;
  instance?: string;
  /** Absent keeps the stored token; empty clears it. */
  bearer?: string;
}

export interface QuotaSourcesSetParams {
  sources: QuotaSourceInput[];
}

export interface ResetCreditRedeemParams {
  provider: ProviderInstance;
  window: string;
  confirm?: boolean;
}

export interface ResetCreditRedeemResult {
  message: string;
}

export type AccountStatus = "signed_in" | "needs_sign_in" | "signed_out" | "unknown";
export interface AccountIdentity { email?: string; plan?: string; organization?: string }
export type AccountSwitchReason = "limit" | "unavailable";
/** A daemon that stores and syncs `Settings.accounts_shared`, sets `AccountSummary.key` / `terminal`, answers `accounts.offers`
 * and signs a signed-out terminal login in (`providers.accounts.login.start` with instance `default`). */
export const ACCOUNTS_SHARED_FEATURE = "accounts.shared.v1";
/** The daemon has `threads.session.clear` (`/clear`) and its transcript rows. */
export const SESSION_CLEAR_FEATURE = "session.clear.v1";
/** The daemon answers side questions about a thread (`threads.aside`, `/btw`). */
export const THREAD_ASIDE_FEATURE = "thread.aside.v1";
/** The daemon has `threads.goal.*` and the `thread_goal_updated` event (#114). */
export const THREAD_GOAL_FEATURE = "thread.goal.v1";
/** `screen.*`: seeing and using a computer's screen from a paired device. */
export const SCREEN_CONTROL_FEATURE = "screen.control.v1";
/** The daemon answers `threads.swarm.get` for Antigravity `/swarm` boards. */
export const THREAD_SWARM_FEATURE = "threads.swarm.v1";
/** The daemon holds a queued follow-up against dispatch while it is edited (`queue.edit_lock`). */
export const QUEUE_EDIT_LOCK_FEATURE = "queue.edit_lock.v1";
/** The daemon pauses queued follow-ups after a stopped, failed, or usage-limited turn (`queue.resume`, `queue.list` holds). */
export const QUEUE_HOLD_FEATURE = "queue.hold.v1";
/** The daemon pauses one queued follow-up on its own (`queue.set_paused`, `QueuedMessage.paused`). */
export const QUEUE_PAUSE_FEATURE = "queue.pause.v1";
/** `harness_updates.check` (ask every release feed now) and `harness_updates.cancel` (stop a waiting or running update). */
export const HARNESS_UPDATE_CONTROL_FEATURE = "harness.update.control.v1";
/** The daemon hands a Pal chat's queued message into the running turn itself. */
export const PAL_QUEUE_JOIN_FEATURE = "pals.queue.join.v1";
/** The daemon supports tagging Pals in regular threads (`threads.pal.stop`, `threads.pal.retry`, consultation events). */
export const FEATURE_THREAD_PAL_MENTIONS = "threads.pal_mentions.v1";
/** The daemon takes `terminals.visibility` votes and pauses terminal polling while every client is hidden. */
export const TERMINAL_VISIBILITY_FEATURE = "terminal.visibility.v1";
/** Account sign-ins and borrows need the `accounts:write` scope; a daemon from before it asks for `access:write`. */
export const ACCOUNTS_WRITE_FEATURE = "accounts.write.v1";
/** A daemon that continues a thread waiting for its limit to reset on request (`threads.account_wait.continue`). */
export const ACCOUNT_WAIT_CONTINUE_FEATURE = "account_wait.continue.v1";
/** ACP agents: the `acp` harness and the `acp.*` methods (`daemon.info` features). */
export const ACP_AGENTS_FEATURE = "acp.agents.v1";
/** `files.list` and `files.search` take `thread_id` and work in that thread's workspace (a worktree). Older daemons list the project. */
export const FILES_THREAD_ROOT_FEATURE = "files.thread_root.v1";
/** `files.search_content`: literal content search, streamed in capped batches. Hide the Text mode without it. */
export const FILES_SEARCH_CONTENT_FEATURE = "files.search_content.v1";
/** `projects.roots.preview` and `projects.roots.apply`: additional folders anywhere on the machine (#997). Hide the Folders editor without it. */
export const PROJECT_ROOTS_FEATURE = "projects.roots.v1";
/** The daemon answers `projects.clone.*` (#461). */
export const PROJECTS_CLONE_FEATURE = "projects.clone.v1";
/** `files.*` and `terminals.create` take `root_id`; thread links open files in a thread's folders. */
export const PROJECT_ROOTS_FILES_FEATURE = "projects.roots.files.v1";
/** `git.*` status, commit, push and staging take `root_id`; a worktree chat gets its own worktree of each read-write Git folder. */
export const PROJECT_ROOTS_GIT_FEATURE = "projects.roots.git.v1";
/** A kept folder id with a new path in `projects.roots.apply` is Locate. Hide Locate without it. */
export const PROJECT_ROOTS_LOCATE_FEATURE = "projects.roots.locate.v1";
/** Preview and apply refuse an existing project whose folders already reach this one. Hide that picker without it. */
export const PROJECT_ROOTS_EXISTING_PROJECT_FEATURE = "projects.roots.existing_project.v1";
/** `github.pr.create` takes `root_id`. Hide folder pull requests without it: an older daemon would open one from the main checkout. */
export const PROJECT_ROOTS_PULL_REQUEST_FEATURE = "projects.roots.pull_request.v1";
/** `git.branches`, `git.switch_branch` and `git.stash_*` take `root_id`. Hide folder branch and stash actions without it: an older daemon would act on the main checkout. */
export const PROJECT_ROOTS_GIT_ACTIONS_FEATURE = "projects.roots.git_actions.v1";
/** `projects.locate_main`: a missing main folder can be pointed at its new home. Hide that Locate without it. */
export const PROJECT_ROOTS_LOCATE_MAIN_FEATURE = "projects.roots.locate_main.v1";
/** `git.log` and the commit source of `threads.diff` take `root_id`. Hide the folder history picker without it: an older daemon would show the main checkout. */
export const PROJECT_ROOTS_GIT_HISTORY_FEATURE = "projects.roots.git_history.v1";

// ---- ACP agents ----

export type AcpInstallKind = "npm" | "uv" | "binary";
export interface AcpRegistryAgent {
  id: string;
  name: string;
  version: string;
  description?: string | null;
  authors?: string[];
  repository?: string | null;
  website?: string | null;
  license?: string | null;
  icon?: string | null;
  install?: AcpInstallKind | null;
  package?: string | null;
  unavailable_reason?: string | null;
  allows_override?: boolean;
  /** The agent its name imitates, when it isn't that agent. */
  looks_like?: string | null;
}
export interface AcpRegistryListParams { force_refresh?: boolean }
export interface AcpRegistryList { agents: AcpRegistryAgent[]; platform: string; fetched_at?: DateTime | null; problem?: Problem | null }
export interface AcpRegistryIconsParams { ids: string[] }
/** Monochrome SVG text by registry id, checked by the daemon; paint it as a tinted glyph. */
export interface AcpRegistryIcons { icons: Record<string, string> }
export type AcpAuthKind = "agent" | "env_var" | "terminal";
export interface AcpAuthEnvVar { name: string; label?: string | null; secret?: boolean; optional?: boolean; set?: boolean }
export interface AcpAuthMethod { id: string; name: string; description?: string | null; kind: AcpAuthKind; env?: AcpAuthEnvVar[]; args?: string[] }
export interface AcpAgentCapabilities {
  protocol_version: number;
  agent_name?: string | null;
  agent_version?: string | null;
  load_session: boolean;
  list_sessions: boolean;
  fork: boolean;
  images: boolean;
  audio?: boolean;
  mcp_http: boolean;
  auth_methods?: AcpAuthMethod[];
}
export interface AcpAgentSummary {
  instance: string;
  name: string;
  agent: AcpAgent;
  latest_version?: string | null;
  capabilities?: AcpAgentCapabilities | null;
  problem?: Problem | null;
  permission_modes: PermissionMode[];
}
export interface AcpAgentsListParams { probe?: boolean }
export interface AcpAgentsList { agents: AcpAgentSummary[] }
export interface AcpAgentsInstallParams { registry_id: string; program?: string | null; name?: string | null }
export interface AcpAgentsAddLocalParams { name: string; program: string; args?: string[]; env?: Record<string, string> }
export interface AcpAgentsUpdateParams {
  instance: string;
  name?: string | null;
  program?: string | null;
  args?: string[] | null;
  env?: Record<string, string>;
  upgrade?: boolean;
}
export interface AcpAgentsSetSecretParams { instance: string; name: string; value: string }
export interface AcpAgentsRemoveParams { instance: string }
/** "Authorize only" sign-in: both daemons need it (the one on the computer with the browser, and the one being signed in). */
export const LOGIN_HANDOFF_FEATURE = "accounts.login.handoff.v1";
export interface LoginHandoffParams { machine_id: MachineId; login_id: string }
/** The loopback port and path a sign-in page returns to on its own machine. */
export interface LoginHandoff { port: number; path: string }
/** Sign-in cards (`koko_request_login`) of another machine: this computer's daemon catches the page's loopback redirect
 *  (`requests.login.handoff`) and the machine being signed in replays it. Both daemons need it. */
export const REQUESTS_LOGIN_HANDOFF_FEATURE = "requests.login.handoff.v1";
export interface RequestsLoginHandoffParams { machine_id: MachineId; approval_id: ApprovalId }
/** Page rows (`browser_open_requested`) of another machine: this computer's daemon catches the page's loopback redirect
 *  (`browser.handoff`) and the agent's machine replays it (`peer.browser.*`). Both daemons need it. */
export const BROWSER_HANDOFF_FEATURE = "browser.handoff.v1";
export interface BrowserHandoffParams { machine_id: MachineId; thread_id: ThreadId; request_id: Uuid }
/** The `login_id` that `providers.accounts.login.handoff.cancel` takes to stop a page row's catch. */
export const browserHandoffId = (threadId: ThreadId, requestId: Uuid): string => `${threadId}/${requestId}`
/** What the waiting program answered a replayed redirect with. */
export interface LoginCallbackResult { status: number; location?: string | null }
/** Stop catching a sign-in's redirect on this computer and let its port go. */
export interface LoginHandoffCancelParams { login_id: string }
/** `url`: the authorize page to open in this computer's browser; the callback is forwarded to the other machine. */
export interface LoginHandoffResult { url: string; expires_at: DateTime }
/** Name, colour and "Only when I choose" of one account, the same on every machine. */
export interface AccountProfile { name?: string | null; color?: string | null; manual_only?: boolean }
export type AccountOfferDismissal = "later" | "never";
export interface AccountOfferState { state: AccountOfferDismissal; fingerprint: string }
/** Account preferences every machine of the network shares. Keys are `<kind>:<email>`, lowercase. */
export interface AccountsShared {
  profiles?: Record<string, AccountProfile>;
  /** The one default account of each agent, on every machine. */
  defaults?: Partial<Record<ProviderKind, string>>;
  /** Per-project accounts, keyed by repository identity. */
  projects?: Record<string, Partial<Record<ProviderKind, string>>>;
  offers?: Record<string, AccountOfferState>;
}
export type AccountOfferKind = "always_on" | "new_machine" | "terminal_login" | "migration_clash";
export interface AccountOfferClash { kind: ProviderKind; machine_id: MachineId; was: string; now: string }
/** `accounts.offers`. `lender` (0.27.2+): the machine that shares sign-ins and whether a new machine's setup may borrow
 * from it; when `usable_for_new` is false, plan sign-ins on the new machine and show `reason`. */
export interface AccountsOffersResult {
  offers: AccountOffer[];
  lender?: LenderStatus;
  /** The effective lender per lendable agent (its own lender, else `lender`). Absent before 0.27.3
   * (`LOGIN_BROKER_PER_KIND_FEATURE`): use `lender` for every agent then. */
  lenders_by_kind?: Partial<Record<ProviderKind, LenderStatus>>;
}
/** One offer card (`accounts.offers`). Dismissed ones are returned too, so the Accounts page can list them. */
export interface AccountOffer {
  /** Stable: `always_on:<machine>`, `new_machine:<machine>`, `terminal_login:<machine>:<kind>`, `clash:<kind>:<machine>`. */
  id: string;
  kind: AccountOfferKind;
  /** Changes when the situation does: a "later" dismissal stops counting then. */
  fingerprint: string;
  machine_id: MachineId;
  machine_name: string;
  provider?: ProviderKind | null;
  /** The account keys involved. */
  keys: string[];
  /** `always_on`: the machines that would borrow. `new_machine`: the machines that already have those accounts. */
  machines: MachineId[];
  clash?: AccountOfferClash | null;
  dismissed?: AccountOfferDismissal | null;
}
export interface AccountSummary {
  /** Instance "default" is the CLI account. */
  provider: ProviderInstance;
  name: string;
  color?: string;
  identity?: AccountIdentity;
  status: AccountStatus;
  is_default: boolean;
  projects: string[];
  directory?: string;
  managed: boolean;
  can_sign_out: boolean;
  /** Set when this account signs in through the login broker (design §9.4). */
  broker?: AccountBroker;
  /** `<kind>:<email>` (lowercase), the same account on every machine. Absent without an email and on older daemons. */
  key?: string | null;
  /** The agent's own login in the shell (instance `default`). Absent on older daemons. */
  terminal?: boolean;
  /** When this status was last checked; a seeded last-known status keeps its original time. */
  checked_at?: string;
}
export type AccountLoginMode = "browser" | "paste" | "device_code" | "terminal";
export type AccountLoginPhase = "starting" | "waiting" | "verifying" | "signed_in" | "failed" | "canceled";
export interface AccountLoginStartParams {
  kind: ProviderKind;
  instance?: string;
  mode: AccountLoginMode;
  directory?: string;
  upstream?: string;
  /** Antigravity only: a new named account, even in Terminal mode. Needs `ANTIGRAVITY_ACCOUNTS_FEATURE`. */
  named?: boolean;
}
export interface AccountLogin {
  id: string;
  kind: ProviderKind;
  instance?: string;
  mode: AccountLoginMode;
  phase: AccountLoginPhase;
  url?: string;
  user_code?: string;
  terminal?: TerminalInfo;
  identity?: AccountIdentity;
  suggested_name?: string;
  suggested_color?: string;
  duplicate_of?: string;
  previous_email?: string;
  error?: string;
  /** `error` as an actionable problem; its `detail` is the harness's own words, for Show details. */
  problem?: Problem;
  expires_at: string;
  /** The harness waits for a loopback redirect: another machine's daemon can catch it (`providers.accounts.login.handoff`). */
  handoff?: { port: number; path: string } | null;
}
/** Params are an AccountLogin. */
export const ACCOUNTS_LOGIN_CHANGED_NOTIFICATION = "providers.accounts.login.changed";
/** Params are a full UsageLimitsResult. */
export const USAGE_LIMITS_CHANGED_NOTIFICATION = "usage.limits.changed";

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  head: string;
  base: string;
  is_draft: boolean;
  author: string;
  updated_at: DateTime;
  author_avatar_url?: string;
  author_is_bot?: boolean;
  created_at?: DateTime;
  additions?: number;
  deletions?: number;
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED */
  review_decision?: string;
  /** MERGEABLE | CONFLICTING | UNKNOWN */
  mergeable?: string;
  /** CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | DRAFT | HAS_HOOKS | UNKNOWN. Lists carry it, so rows group without a detail fetch. */
  merge_state_status?: string;
  /** Set while GitHub auto-merge is armed. */
  auto_merge?: PrAutoMerge;
  /** Set while the pull request sits in the base branch's merge queue (detail reads). */
  merge_queue?: PrMergeQueue;
  labels?: PrLabel[];
  checks_summary?: PrChecksSummary;
  /** Group projects: the member repository (path relative to the group folder). Absent for single projects. */
  repo?: string;
}
/** `merge_method`: squash | merge | rebase. */
export interface PrAutoMerge { enabled_by?: string; merge_method: string }
/** A merge queue entry. `state`: QUEUED | AWAITING_CHECKS | MERGEABLE | UNMERGEABLE | LOCKED; `position` is 1-based. */
export interface PrMergeQueue { position: number; state: string; estimated_time_to_merge?: number; enqueued_by?: string }
export interface PrPerson { login: string; avatar_url?: string; is_bot?: boolean }
export interface PrLabel { name: string; color: string }
export interface PrChecksSummary { total: number; passed: number; failed: number; pending: number; skipped: number }

export interface GitStatusParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_FEATURE`. */
  root_id?: ProjectRootId;
}

export interface GitStatus {
  is_git: boolean;
  /** The working folder no longer exists (#479), as opposed to a plain folder. Absent when false and from an older daemon. */
  missing?: boolean;
  branch?: string | null;
  dirty_files: number;
  /** Files with staged changes. Absent from an older daemon. */
  staged_files?: number;
  /** Files with unstaged or untracked changes. Absent from an older daemon. */
  unstaged_files?: number;
  /** Files with merge conflicts. Absent from an older daemon. */
  conflicted_files?: number;
  /** A git operation in progress (`merge`, `rebase`, ...); writes pause while one runs. */
  operation?: string | null;
  /** The remote a push goes to (`origin` when present, else the first remote). */
  remote?: string | null;
  ahead: number;
  behind: number;
  upstream?: string | null;
  remote_url?: string | null;
  pull_request?: PullRequest | null;
  /** Why a folder that is a repository reads as not git, e.g. git refusing a folder another user owns. */
  issue?: string | null;
  /** Every changed file with its staged/unstaged state. Absent from an older daemon. */
  files?: GitFileStatus[];
  /** Group threads: one entry per member in project order, excluded ones too. The fields above are the primary's. */
  repos?: RepoGitStatus[];
}

/** One changed file: which side of the index its change sits on. */
export interface GitFileStatus {
  path: string;
  /** A staged rename/copy's original path. */
  old_path?: string;
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  conflicted?: boolean;
}

/** One member's git state in a group thread (the `GitStatus` fields are flattened in). */
export interface RepoGitStatus extends Omit<GitStatus, "repos"> {
  repo: string;
  name: string;
  included: boolean;
  status: MemberStatus;
}

export interface GitBranchesParams {
  project_id: ProjectId;
  /** With `root_id`, the thread whose additional folder to list branches for (#997). Needs `PROJECT_ROOTS_GIT_ACTIONS_FEATURE`. */
  thread_id?: ThreadId;
  /** One of the thread's additional folders, a Git checkout, instead of the project folder. */
  root_id?: ProjectRootId;
  /** Group projects: the member whose branches to list. Defaults to the primary. */
  repo?: string;
  /** Fetch every remote first (prunes deleted branches; never prompts for credentials). */
  fetch?: boolean;
  /** Also list remote-tracking branches (`origin/feature`) that have no local branch of the same name. */
  include_remote?: boolean;
}

export interface BranchInfo {
  name: string;
  is_current: boolean;
  upstream?: string | null;
  /** Committer time of the tip commit, unix seconds. */
  committed_at: number;
  /** A remote-tracking branch (`name` is `origin/feature`). Starting a chat on it in the checkout makes a local branch
   *  that tracks it. */
  remote?: boolean;
}

export interface GitBranchesResult {
  current?: string | null;
  /** The base branch last picked for this project on this machine, while it still exists: a new chat opens with it selected. */
  remembered?: string | null;
  /** Local branches, most recently committed first. Empty when the project is not a repository. */
  branches: BranchInfo[];
}

export interface GitCommitParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_FEATURE`. */
  root_id?: ProjectRootId;
  /** Omit to generate a message. A given message is committed exactly as written. */
  message?: string;
  /** Stage every change first. Omit or true: all changes; false: staged only. */
  include_unstaged?: boolean;
}

export interface GitCommitDraftParams {
  thread_id: ThreadId;
  /** Omit or true: all changes. False: staged only, matching the commit. */
  include_unstaged?: boolean;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_FEATURE`. */
  root_id?: ProjectRootId;
}

export interface GitCommitDraftResult {
  /** The generated draft to prefill, editable. Empty for a group thread (each member generates its own). */
  message: string;
}

export interface GitPushParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_FEATURE`. */
  root_id?: ProjectRootId;
  /** Force push (`--force-with-lease`); needs both confirmations naming the branch and remote. */
  force?: boolean;
  confirm_branch?: string;
  confirm_remote?: string;
}

export interface RepoPush {
  repo: string;
  branch: string;
  remote: string;
}

/** Stage, unstage or discard whole files by repository-relative path. The reply is the fresh status. */
export interface GitPathsParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_FEATURE`. */
  root_id?: ProjectRootId;
  paths: string[];
  /** One hunk patch for the single named path. Stage applies it to the index, unstage in reverse. */
  patch?: string;
}

export interface GitStashCreateParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_ACTIONS_FEATURE`. */
  root_id?: ProjectRootId;
  message?: string;
  include_untracked?: boolean;
}

export interface GitStashListParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_ACTIONS_FEATURE`. */
  root_id?: ProjectRootId;
}

/** One stash entry, newest first in the list. */
export interface GitStash {
  index: number;
  /** Stash commit id, stable while the entry exists. Absent from older daemons. */
  id?: string;
  message: string;
  /** Unix seconds. */
  created_at: number;
}

export interface GitStashListResult {
  stashes: GitStash[];
}

export interface GitStashActionParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_ACTIONS_FEATURE`. */
  root_id?: ProjectRootId;
  index: number;
  /** Picked stash commit id. The daemon refuses if the list shifted. */
  expected_id?: string;
}

export interface GitPushResult {
  branch: string;
  remote: string;
  ahead?: number;
  forced?: boolean;
  /** Cancelled while it ran. The remote may already have accepted it. */
  cancelled?: boolean;
  /** Group threads: every member pushed, in project order. */
  repos?: RepoPush[];
}

/** Stop the push running for this thread. Needs `GIT_PUSH_CANCEL_FEATURE`. */
export interface GitPushCancelParams {
  thread_id: ThreadId;
  root_id?: ProjectRootId;
}

export interface GitPushCancelResult {
  /** A push was running and was told to stop; false when it had finished. */
  cancelled: boolean;
}

export const GIT_PUSH_CANCEL_FEATURE = "git.push_cancel.v1";

/** Switch or create a branch in the thread's checkout. Needs `GIT_SWITCH_BRANCH_FEATURE`. */
export interface GitSwitchBranchParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_GIT_ACTIONS_FEATURE`. */
  root_id?: ProjectRootId;
  branch: string;
  create?: boolean;
}

export const GIT_SWITCH_BRANCH_FEATURE = "git.switch_branch.v1";

export interface GitCommitResult {
  /** The primary's commit, or the first member committed in a group thread. */
  commit: string;
  message: string;
  /** Group threads: every member committed, in project order. */
  commits?: RepoCommit[];
  /** Commits on HEAD that no remote branch has yet. */
  ahead?: number;
}

export interface RepoCommit {
  repo: string;
  commit: string;
  message: string;
}

export interface PrCreateGroupParams {
  thread_id: ThreadId;
  /** Default: every included member with changes and a GitHub remote. */
  repos?: string[];
  draft?: boolean;
  /** Defaults to true. */
  commit_first?: boolean;
}

export interface RepoPullRequest {
  repo: string;
  pull_request: PullRequest;
}

export interface PrCreateGroupResult {
  pull_requests: RepoPullRequest[];
  /** `path` is the member; `reason` says why it got no pull request. */
  skipped?: RejectedFolder[];
}

export interface PrCreateParams {
  thread_id: ThreadId;
  /** One of the thread's additional folders (#997), a Git checkout, instead of its main checkout. Needs `PROJECT_ROOTS_PULL_REQUEST_FEATURE`. */
  root_id?: ProjectRootId;
  title?: string;
  body?: string;
  base?: string;
  draft?: boolean;
  commit_first?: boolean;
}

export interface PrListParams {
  project_id: ProjectId;
  state?: string;
  limit?: number;
}

export interface PrListResult {
  /** Group projects: every member's pull requests in member order, each tagged with `repo`. */
  pull_requests: PullRequest[];
  /** Group projects only: one row per member, with why its list is missing. */
  repos?: PrListRepo[];
}
export interface PrListRepo {
  /** Member path, relative to the group folder ("." is the folder itself). */
  repo: string;
  name: string;
  /** "No GitHub remote", a missing folder or the `gh` error. */
  error?: string;
  /** Not on GitHub (no remote `gh` knows): nothing to list, and no error to show. */
  skipped?: boolean;
  /** What `error` means and how to fix it, when the daemon knows (as an RPC error's `data.problem`). */
  problem?: Problem;
}

/** One issue (`github.issue.list`, `github.issue.detail`). */
export interface Issue {
  number: number
  title: string
  url: string
  /** OPEN | CLOSED */
  state: string
  /** COMPLETED | NOT_PLANNED | REOPENED, when GitHub says why the issue was closed. */
  state_reason?: string
  author: string
  author_avatar_url?: string
  author_is_bot?: boolean
  created_at: string
  updated_at: string
  labels?: PrLabel[]
  assignees?: PrPerson[]
  milestone?: string
  /** Numbers of the pull requests that will close this issue when they merge. */
  linked_pull_requests?: number[]
  /** Group projects: the member repository the issue is in. */
  repo?: string
}
export interface IssueListParams {
  project_id: ProjectId
  /** open (default) | closed | all */
  state?: string
  search?: string
  /** Only issues with every one of these labels. */
  labels?: string[]
  /** A login, or `@me`. */
  assignee?: string
  /** 1-100, default 30. */
  limit?: number
  /** Issues to skip, newest first. */
  offset?: number
  /** Group projects: only this member repository (omit to merge every member). */
  repo?: string
}
export interface IssueListResult {
  /** Group projects: every member's issues, each tagged with `repo`. */
  issues: Issue[]
  has_more?: boolean
  /** The repository's labels for the Labels filter (first page only). */
  labels?: PrLabel[]
  /** Group projects only: one row per member, with why its list is missing. */
  repos?: PrListRepo[]
}
export interface IssueDetailParams { project_id: ProjectId; number: number; repo?: string }
export interface IssueComment {
  id: string
  author: string
  author_avatar_url?: string
  author_is_bot?: boolean
  body: string
  created_at: string
  url: string
}
/** `github.issue.comment`: a comment on an issue or a pull request's conversation. `repo`: the member of a group project. */
export interface IssueCommentParams { project_id: ProjectId; number: number; body: string; repo?: string }
export interface IssueLinkedPull {
  number: number
  title: string
  url: string
  /** OPEN | MERGED | CLOSED */
  state: string
}
export interface IssueDetailResult {
  issue: Issue
  body: string
  /** The first comments, oldest first (at most 100). */
  comments: IssueComment[]
  /** All comments; more than `comments` holds when the thread is long. */
  comment_count: number
  pull_requests?: IssueLinkedPull[]
}

/** `repo`: the member of a group project (a `PullRequest.repo`); a group project requires it. `background`: a followed pull request being re-read; background reads stay out of the last slice of GitHub API quota. */
export interface PrDetailParams { project_id: ProjectId; number: number; repo?: string; background?: boolean }
export interface PrCheck {
  name: string
  /** QUEUED | IN_PROGRESS | COMPLETED (check runs); empty for a commit status. */
  status: string
  /** GitHub's own conclusion, never folded: SUCCESS | FAILURE | CANCELLED | TIMED_OUT | ACTION_REQUIRED | SKIPPED | NEUTRAL | STALE | STARTUP_FAILURE, or a commit status's state. */
  conclusion: string
  url: string
  /** The branch rules require it. Absent when GitHub did not say (then treat as unknown, not optional). */
  is_required?: boolean
  /** GitLab marked this job allowed to fail: a failed or canceled result is non-blocking and never counts as a failed check. */
  allow_failure?: boolean
  workflow_name?: string
  /** RFC 3339. */
  started_at?: string
  /** RFC 3339; absent while running. */
  completed_at?: string
}
export interface PrDetailResult { pull_request: PullRequest; body: string; head_sha: string; reviewers: string[]; checks: PrCheck[]; changed_files: number
  /** CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | DRAFT | HAS_HOOKS | UNKNOWN */
  merge_state_status?: string
  reviews?: PrReviewer[]
  /** Issue comments plus review threads; absent when the count query failed. */
  comment_count?: number
  merged_at?: DateTime
  merged_by?: string
  closed_at?: DateTime
  assignees?: PrPerson[]
  /** What the signed-in GitHub account may do here. Absent when GitHub did not answer: show no bypass or branch-update actions. */
  viewer?: PrViewer
  /** Commits the base has that the head lacks; read only while `merge_state_status` is BEHIND. */
  behind_by?: number
  /** `checks` stopped at 500 entries. */
  checks_truncated?: boolean
  timeline_counts?: PrTimelineCounts
  /** Provider-named merge blockers the verdict cannot derive from checks or reviews. */
  merge_blockers?: string[]
  /** Latest-review history hit the read cap: approval state cannot be read reliably. */
  reviews_truncated?: boolean
  /** The base branch merges through a merge queue: ready pull requests join it instead of merging directly. */
  merge_queue_required?: boolean
}
export interface PrViewer {
  /** Write access or above. */
  can_merge: boolean
  /** May bypass branch protection ("Merge anyway"). */
  can_merge_as_admin: boolean
  can_update_branch: boolean
  can_enable_auto_merge: boolean
  can_disable_auto_merge: boolean
  /** May take a draft out of draft. */
  can_mark_ready: boolean
  /** May rename the title. Absent from older daemons: show no rename pencil. */
  can_rename?: boolean
  /** Allowed merge methods in the order squash, merge, rebase. */
  merge_methods: MergeMethod[]
  /** The signed-in account's login, when the host said. */
  login?: string
  /** The signed-in account authored this pull request. */
  is_author?: boolean
  /** The host supports approving here and the account may submit an approval. */
  can_approve?: boolean
  /** An approval from this account counts toward the required review. */
  approval_counts?: boolean
  /** The account's latest review: APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED. */
  review_state?: string
  /** The head commit that latest review was submitted against. */
  review_commit?: string
}
export type MergeMethod = "squash" | "merge" | "rebase";
export interface PrTimelineCounts { comments: number; reviews: number; commits: number }
/** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | REQUESTED */
export interface PrReviewer { login: string; avatar_url?: string; is_bot?: boolean; state: string; commit_sha?: string }
export type PrPageKind = "files" | "comments" | "reviews" | "review_comments" | "checks" | "timeline";
/** `cursor`: `timeline` only, the previous page's `next_cursor`; omit for the first page. */
export interface PrPageParams { project_id: ProjectId; number: number; kind: PrPageKind; page?: number; repo?: string; cursor?: string }
/** `sha` is the file's blob at the head: it changes when the file does. */
export interface PrFile { path: string; old_path: string | null; status: string; additions: number; deletions: number; patch: string; patch_truncated: boolean; sha?: string; generated?: boolean }
export interface PrReviewEntry { id: number; author: string; body: string; state: string; path: string | null; line: number | null; side: string | null; url: string; updated_at: string; avatar_url?: string; author_is_bot?: boolean }
export interface PrGuideStep { title: string; body: string; path?: string; start_line?: number; end_line?: number; look_closely?: boolean; mechanical?: boolean }
export interface PrReviewGuide { head_sha: string; summary: string; steps: PrGuideStep[]; written_at: string }
export interface PrGuideGetParams { project_id: ProjectId; number: number; repo?: string; current_head_sha?: string }
export interface PrGuideSetParams { project_id: ProjectId; number: number; repo?: string; head_sha: string; summary: string; steps: PrGuideStep[] }
export interface PrGuideResult { guide: PrReviewGuide | null; stale: boolean }
export interface PrPageResult {
  checks?: PrCheck[]
  files: PrFile[]
  entries: PrReviewEntry[]
  page: number
  has_more: boolean
  /** `timeline` only, oldest first. */
  timeline?: PrTimelineEvent[]
  /** `timeline` only: pass as `cursor` for the following page; present while `has_more`. */
  next_cursor?: string
}
export type PrTimelineKind =
  | "comment"
  | "review"
  | "commit"
  | "force_push"
  | "review_requested"
  | "ready_for_review"
  | "converted_to_draft"
  | "merged"
  | "closed"
  | "reopened";
export interface PrTimelineInline { path: string; line?: number; body: string; url: string }
export interface PrTimelineEvent {
  /** GitHub's node id: the row key. */
  id: string
  kind: PrTimelineKind
  /** RFC 3339. */
  created_at: string
  /** Empty when the account is gone. */
  author: string
  avatar_url?: string
  author_is_bot?: boolean
  /** Comment or review text, or a commit's first line. */
  body?: string
  /** `review`: APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING. */
  state?: string
  url?: string
  /** `commit`: the commit. `force_push`: the new head. */
  sha?: string
  /** `force_push`: the replaced head. */
  before_sha?: string
  /** `review_requested`: the user or team asked. */
  target?: string
  /** `review`: its first 20 inline comments. */
  inline_comments?: PrTimelineInline[]
  inline_count?: number
}
export type PrActionKind =
  | "comment"
  | "approve"
  | "request_changes"
  | "checkout"
  | "merge"
  | "close"
  | "enable_auto_merge"
  | "disable_auto_merge"
  | "enqueue"
  | "dequeue"
  | "update_branch"
  | "mark_ready"
  | "rename";
export interface PrInlineComment { path: string; line: number; side: string; body: string }
export interface PrActionParams { project_id: ProjectId; number: number; action: PrActionKind; body?: string; inline_comments?: PrInlineComment[]; head_sha?: string; thread_id?: ThreadId; for_repair?: boolean; repo?: string
  /** `merge` and `enable_auto_merge`: squash (default) | merge | rebase. */
  merge_method?: MergeMethod
  /** `merge`: bypass branch protection ("Merge anyway"); GitHub refuses unless the account may. */
  admin?: boolean
  /** `rename`: the new title. */
  title?: string
}

// GitHub Actions (ADE-97): workflow runs, jobs and steps, bounded job logs, reruns, cancel and dispatch.
/** One workflow run. `status`: queued | in_progress | completed | waiting | requested | pending. `conclusion` is empty until it completes. */
export interface WorkflowRun {
  id: number
  provider?: string
  /** The run's number within its workflow. */
  number: number
  attempt: number
  workflow_name: string
  workflow_id: number
  /** `.github/workflows/ci.yml` */
  workflow_path?: string
  /** The commit title or the dispatch's run name. */
  title: string
  /** The branch or tag. */
  head_branch: string
  head_sha: string
  event: string
  status: string
  conclusion?: string
  url: string
  created_at: DateTime
  started_at?: DateTime
  duration_seconds?: number
  updated_at: DateTime
  /** Who started this attempt. */
  actor?: string
  pull_requests?: number[]
}
/** `workflow`: an id or file name. `status`: a status or a conclusion (in_progress, failure, …). */
/** `pages`: pages to read from `page` on (1–5). `pulls`: also name each branch's pull request. */
export interface ActionsRunsParams { project_id: ProjectId; repo?: string; workflow?: string; branch?: string; status?: string; event?: string; page?: number; per_page?: number; pages?: number; pulls?: boolean }
export interface ActionsRunsResult {
  runs: WorkflowRun[]
  total_count: number
  page: number
  has_more: boolean
  /** The signed-in `gh` account. */
  viewer?: string
  /** With `pulls`: each head branch's latest pull request. */
  pulls?: BranchPull[]
}
/** `state`: OPEN | CLOSED | MERGED */
export interface BranchPull { branch: string; number: number; state: string }
export interface WorkflowStep { number: number; name: string; status: string; conclusion?: string; started_at?: DateTime; completed_at?: DateTime }
export interface WorkflowJob {
  id: number
  name: string
  status: string
  conclusion?: string
  started_at?: DateTime
  completed_at?: DateTime
  url: string
  labels?: string[]
  steps: WorkflowStep[]
  stage?: string
  allow_failure?: boolean
  trigger?: boolean
  downstream_url?: string
  external_url?: string
}
/** `attempt`: an earlier attempt instead of the latest. */
export interface ActionsRunParams { project_id: ProjectId; repo?: string; run_id?: number; job_id?: number; attempt?: number; head_sha?: string }
export interface ActionsRunResult {
  run: WorkflowRun
  jobs: WorkflowJob[]
  /** The jobs the workflow file declares at the run's commit; absent when it can't be read. */
  workflow_jobs?: WorkflowJobSpec[]
  /** GitLab stages in pipeline order, when available. */
  stage_order?: string[]
  /** Every attempt's outcome, oldest first, when there was more than one. */
  attempts?: RunAttempt[]
}
/** One job of a workflow file. `name` keeps its `${{ }}` expressions; `matrix` lists the matrix's keys (empty for one built by an expression). */
export interface WorkflowJobSpec { id: string; name?: string; needs?: string[]; matrix?: string[]; uses?: string; conditional?: boolean }
export interface RunAttempt { attempt: number; status: string; conclusion?: string }
/** `excerpt`: instead of `offset`, the lines around the job's errors (or its tail), bounded for an agent prompt. */
export interface ActionsLogParams { project_id: ProjectId; repo?: string; job_id: number; run_id?: number; offset?: number; limit?: number; excerpt?: boolean }
export interface ActionsLogResult {
  /** False while the job runs: GitHub publishes the log when it finishes. */
  available: boolean
  /** Without timestamps; ANSI codes kept for the client to map. */
  lines: string[]
  offset: number
  total_lines: number
  /** 0-based `##[error]` lines (first 50). */
  error_lines?: number[]
  clipped?: boolean
}
/** `artifact_id` 0 lists the commit's report artifacts; otherwise that artifact's Markdown and HTML reports are read as text. HTML is source only. */
export interface ActionsArtifactsParams { project_id: ProjectId; repo?: string; head_sha: string; artifact_id?: number }
export interface ReportArtifact { id: number; name: string; size_bytes: number; run_id: number; expired?: boolean }
export interface ReportFile { path: string; kind: 'markdown' | 'html'; size_bytes: number; content?: string; too_large?: boolean }
export interface ActionsArtifactsResult { artifacts: ReportArtifact[]; files?: ReportFile[] }
export interface Workflow { id: number; name: string; path: string; state: string }
export interface ActionsWorkflowsParams { project_id: ProjectId; repo?: string }
export interface ActionsWorkflowsResult { workflows: Workflow[]; default_branch?: string }
/** `kind`: string | boolean | choice | number | environment. */
export interface WorkflowInput { name: string; description?: string; required?: boolean; default?: string; kind: string; options?: string[] }
export interface ActionsWorkflowParams { project_id: ProjectId; repo?: string; workflow: string; ref?: string }
export interface ActionsWorkflowResult { dispatchable: boolean; inputs: WorkflowInput[] }
export type ActionsActionKind = "rerun" | "rerun_failed" | "rerun_job" | "cancel"
export interface ActionsActionParams { project_id: ProjectId; repo?: string; action: ActionsActionKind; run_id: number; job_id?: number; head_sha?: string }
export interface ActionsActionResult { run_id?: number }
export interface ActionsDispatchParams { project_id: ProjectId; repo?: string; workflow: string; ref: string; inputs?: Record<string, string> }
/** `github.starred` / `github.star`: the daemon's configured Koko repository through `gh`. */
export type GithubStarredParams = Record<string, never>
export interface GithubStarredResult {
  /** GitHub answered 204. False on 404, and when `gh` is missing or signed out. */
  starred: boolean
  /** `gh` is installed and signed in, so `github.star` can star the repository. */
  can_star: boolean
  /** GitHub owner/repository. Absent on older daemons. */
  repository?: string
}
export type GithubStarParams = Record<string, never>
export interface WorktreeInspectParams { thread_id: ThreadId }
export interface WorktreeInspectResult { path: string; branch: string; exists: boolean; clean: boolean; merged: boolean; merged_explanation?: string; ignored_files: number; blockers: string[]; eligible: boolean }
export interface WorktreeRemoveParams { thread_id: ThreadId; force?: boolean; delete_branch?: boolean }
/** Preview a worktree branch merge. Needs `WORKTREE_MERGE_FEATURE`. */
export interface WorktreeMergePreviewParams { thread_id: ThreadId; target_branch?: string }
export type WorktreeMergeVerdict = "fast_forward" | "already_merged" | "diverged" | "dirty_worktree" | "dirty_target" | "target_checked_out" | "same_branch" | "no_target";
export interface WorktreeMergeCommit { id: string; subject: string }
export interface WorktreeMergePreviewResult { source_branch: string; targets: string[]; target_branch: string | null; commits: WorktreeMergeCommit[]; commit_count: number; verdict: WorktreeMergeVerdict; message: string; source_head: string; target_head: string | null }
export interface WorktreeMergeParams { thread_id: ThreadId; target_branch: string; expected_source_head: string; expected_target_head: string }
export interface WorktreeMergeResult { target_branch: string; head: string; already_merged: boolean; inspect: WorktreeInspectResult }
export const WORKTREE_MERGE_FEATURE = "threads.worktree.merge.v1";

export interface ProvidersListParams {
  project_id?: ProjectId;
  /** Bypass the daemon's short-lived provider catalog cache. */
  force_refresh?: boolean;
}

export interface FilesSearchParams {
  project_id: ProjectId;
  query?: string;
  limit?: number;
  /** Search this thread's workspace (its worktree) instead of the project root; needs `FILES_THREAD_ROOT_FEATURE`. */
  thread_id?: ThreadId;
  /** Opaque composer panel id: a newer search from the same connection and panel cancels the previous one (empty result). */
  panel?: string;
  /** One of the project's additional folders (#997): paths are relative to it. Needs `PROJECT_ROOTS_FILES_FEATURE`. */
  root_id?: ProjectRootId;
}

export interface FilesSearchResult {
  /** Paths relative to the project root, best match first. */
  files: string[];
  /** Folders relative to the project root, best match first; absent from older daemons. */
  folders?: string[];
  total: number;
}

export interface FilesSearchContentParams {
  project_id: ProjectId;
  /** Literal text to find in file contents. Case-insensitive unless `case_sensitive`. */
  query: string;
  case_sensitive?: boolean;
  whole_word?: boolean;
  /** Matches per batch, capped by the daemon. */
  limit?: number;
  /** Opaque resume point from the previous batch's `next_cursor`. */
  cursor?: string;
  thread_id?: ThreadId;
  root_id?: ProjectRootId;
  /** Opaque panel id: a newer search from the same connection and panel cancels the previous batch. */
  panel?: string;
}

export interface FileContentMatch {
  path: string;
  /** 1-based line number. */
  line: number;
  /** The matching line, trimmed and clipped around the match when long. */
  text: string;
  /** Match start and end in `text`, in UTF-16 code units. */
  match_start: number;
  match_end: number;
}

export interface FilesSearchContentResult {
  matches: FileContentMatch[];
  /** Pass back as `cursor` for the next batch. Absent when the search is done. */
  next_cursor?: string;
  total_files: number;
  skipped_binary?: number;
  skipped_large?: number;
}

export type FileEntryKind = "file" | "directory";

export interface FileEntry {
  name: string;
  /** Path relative to the project root. */
  path: string;
  kind: FileEntryKind;
  size?: number | null;
  /** When the entry last changed, on the machine that owns the files. Absent from older daemons. */
  modified_at?: string | null;
}

export interface FilesListParams {
  project_id: ProjectId;
  /** Directory relative to the project root (or the thread's workspace); empty for the root. */
  path?: string;
  /** List this thread's workspace (its worktree) instead of the project root; needs `FILES_THREAD_ROOT_FEATURE`. */
  thread_id?: ThreadId;
  /** One of the project's additional folders (#997): paths are relative to it. Needs `PROJECT_ROOTS_FILES_FEATURE`. */
  root_id?: ProjectRootId;
}

export interface FilesListResult {
  entries: FileEntry[];
}

export interface FilesReadParams {
  project_id: ProjectId;
  path: string;
  max_bytes?: number;
  /** A `version` from an earlier read: an unchanged file returns `unchanged` with no content. */
  if_version?: string;
  /** One of the project's additional folders (#997): paths are relative to it. Needs `PROJECT_ROOTS_FILES_FEATURE`. */
  root_id?: ProjectRootId;
  /** Manual override: decode as this legacy encoding label instead of detecting. */
  encoding?: string;
}

export interface ThreadFileReadParams {
  thread_id: ThreadId;
  path: string;
  max_bytes?: number;
  if_version?: string;
  /** Manual override: decode as this legacy encoding label instead of detecting. */
  encoding?: string;
}

/** Replace an existing text file (atomically). `expected_version` makes a newer file on disk a CONFLICT error. */
export interface FilesWriteParams {
  project_id: ProjectId;
  path: string;
  content: string;
  expected_version?: string;
  /** One of the project's additional folders (#997): paths are relative to it. Needs `PROJECT_ROOTS_FILES_FEATURE`. */
  root_id?: ProjectRootId;
  /** The legacy encoding the file was read in; the save writes it back in that encoding. */
  encoding?: string;
  /** The user explicitly chose to convert the file to UTF-8 on this save. */
  convert_to_utf8?: boolean;
}

export interface ThreadFileWriteParams {
  thread_id: ThreadId;
  path: string;
  content: string;
  expected_version?: string;
  /** The legacy encoding the file was read in; the save writes it back in that encoding. */
  encoding?: string;
  /** The user explicitly chose to convert the file to UTF-8 on this save. */
  convert_to_utf8?: boolean;
}

export interface FilesWriteResult {
  version: string;
  size: number;
}

export interface ThreadFilesResolveParams {
  thread_id: ThreadId;
  /** Paths as written, without a `:line` or `#L` suffix. At most 200. */
  paths: string[];
}

export interface ThreadFilesResolveResult {
  /** Per requested path: the file relative to the thread cwd, or null. */
  paths: (string | null)[];
}

export type OutsideAllow = "check" | "once" | "folder";
export type OutsideVerdict = "open" | "ask" | "refused";
export interface ThreadFileOutsideParams {
  thread_id: ThreadId;
  /** As written in the link: absolute, or relative to the thread cwd. */
  path: string;
  /** `once` / `folder`: allow it (the desktop app on the daemon's own machine only). Absent: only ask. */
  allow?: OutsideAllow;
}
export interface ThreadFileOutsideResult {
  verdict: OutsideVerdict;
  /** What `threads.files.read` opens. */
  path?: string;
  /** The folder "Always allow this folder" would add; absent when it can never be allowed. */
  folder?: string;
  /** In the system's temporary folder, where agents keep scratch files. */
  scratch?: boolean;
  /** Why the file cannot open from this client. */
  reason?: string;
}

/** A video a reply shows (`![demo](out/demo.mp4)`), named as an image reference is. */
export interface ThreadVideoParams {
  thread_id: ThreadId;
  path: string;
  /** Also mint a ticket for the player page `GET /video/{ticket}`. */
  play?: boolean;
}
export interface ThreadVideoResult {
  name: string;
  size: number;
  /** `video/mp4`, `video/webm`, `video/quicktime`, `audio/mpeg`, `audio/wav`, `audio/mp4`, `audio/ogg` or `audio/flac`. */
  mime: string;
  /** With `play`: `/video/{ticket}` is the player, `/video/{ticket}/media` the file by range. */
  ticket?: string;
}

/** A PDF from a thread's workspace, an allowed outside path, or a stored asset/media hash. */
export interface ThreadPdfParams {
  thread_id: ThreadId;
  /** File path (relative to the thread's folder, project checkout, absolute, `~/…`, or `file://…`). */
  path?: string;
  /** Root for relative `path`: `"thread"` (default) or `"project"`. */
  root?: "thread" | "project";
  /** Stored upload UUID or content-addressed media hash. */
  asset_id?: string;
  /** Also mint a ticket for `GET /pdf/{ticket}/`. */
  open?: boolean;
}
export interface ThreadPdfResult {
  name: string;
  size: number;
  mime: string;
  /** With `open`: `/pdf/{ticket}/` is the viewer and `/pdf/{ticket}/media` serves the bytes by range. */
  ticket?: string;
}

export interface ArchiveEntry {
  name: string;
  size: number;
  compressed_size: number;
  directory: boolean;
  encrypted?: boolean;
}

export interface ArchiveListing {
  entries: ArchiveEntry[];
  total_entries: number;
  truncated?: boolean;
}

export interface FilesReadResult {
  content: string;
  /** The legacy encoding `content` was decoded from, when it was not UTF-8. */
  encoding?: string;
  truncated: boolean;
  binary: boolean;
  size: number;
  /** Opaque on-disk version (modification time and size). */
  version?: string;
  /** True when `if_version` still matched; `content` is empty. */
  unchanged?: boolean;
  /** A file outside the workspace the user allowed Koko to open: nothing writes to it. */
  read_only?: boolean;
  /** For a binary file that is a ZIP container, its bounded entry listing. */
  archive?: ArchiveListing;
}

export type SkillScope =
  "project" | "repo" | "user" | "system" | "admin" | "app" | "plugin" | "other";

export interface SkillInfo {
  name: string;
  display_name?: string | null;
  description?: string | null;
  path: string;
  scope: SkillScope;
  enabled: boolean;
  /** Set on a skill listed from another agent's folder (`include_other_agents`): the home it lives in. */
  home?: SkillHome | null;
  /**
   * The provider plugin this skill comes from (`interfaces`). On a plugin's own row the scope stays "app"; on a standalone
   * skill it means the plugin ships an identical copy, which `skills.list` leaves out. An older daemon omits it.
   */
  plugin?: string | null;
}

export interface SkillsListParams {
  /** Omit to follow defaults; "default" selects the CLI account. */
  instance?: string;
  project_id: ProjectId;
  provider: ProviderKind;
  /** Also list the skills in other agents' folders, each tagged with its `home`. An older daemon ignores it. */
  include_other_agents?: boolean;
  /** Skip plugin and connected-app mentions for skill pickers. Older daemons return the full catalog. */
  skills_only?: boolean;
}

/**
 * `skills.read`: one skill for its page. Only a skill the daemon lists opens (the project's for `provider`, or without a
 * project one in a user skill folder), and only files inside its folder.
 */
export interface SkillsReadParams {
  /** The skill's `SKILL.md`, as `skills.list` gives it, or its folder. */
  path: string;
  /** A file of the skill's folder, relative to it. Omitted: `SKILL.md`. */
  file?: string;
  project_id?: ProjectId;
  provider?: ProviderKind;
  instance?: string;
  max_bytes?: number;
}

/** A file of a skill's folder, relative to it with `/` between parts. */
export interface SkillFileEntry {
  path: string;
  size: number;
}

export interface SkillsReadResult {
  skill: SkillInfo;
  /** The skill's folder, absolute. */
  folder: string;
  /** The file read, relative to `folder`. */
  file: string;
  read: FilesReadResult;
  /** `SKILL.md` first; hidden folders and `node_modules` left out. */
  files: SkillFileEntry[];
  files_truncated?: boolean;
}

export interface SkillsListResult {
  skills: SkillInfo[];
}

export interface AssetInfo {
  id: AssetId;
  name: string;
  media_type: string;
  size: number;
  created_at: DateTime;
}

export interface PairingCreateParams {
  label?: string;
  role?: ClientRole | null;
  /** Required when role is operator or admin. */
  allow_elevated?: boolean;
  expires_in_secs?: number | null;
  allowed_machines?: string[] | null;
  allowed_projects?: string[] | null;
  /** Hold a device that uses the code until the host calls `access.pairing.approve`. */
  require_approval?: boolean;
}

export interface PairingCreateResult {
  code: string;
  expires_at: DateTime;
  endpoints: string[];
  /** Follows the invitation with `access.pairing.status`; absent from older daemons. */
  pairing_id?: string | null;
  /** Whether a device that uses the code waits for approval; absent from daemons without approval. */
  require_approval?: boolean;
}
export type PairingState =
  | "pending"
  | "joined"
  | "expired"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "cancelled";
/** A device asking to join. `label` is the device's own claim; `source` is the address the host saw. */
export interface PairingRequest {
  label: string;
  role: ClientRole;
  source?: string | null;
  requested_at: DateTime;
}
/** `POST /pair` (and `POST /pair/claim` once approved) answers 200 with this. */
export interface PairResponse {
  token: string;
  scopes: Scope[];
  environment_id: string;
  role?: ClientRole | null;
  expires_at?: DateTime | null;
  allowed_machines?: string[] | null;
  allowed_projects?: string[] | null;
}
/** `POST /pair` answers 202 with this when the host must approve; `claim` is given only there. */
export interface PairAwaitingApproval {
  claim?: string | null;
  environment_id: string;
  expires_at: DateTime;
}
export interface PairedDevice {
  token_id: string;
  label: string;
  role: ClientRole;
  joined_at: DateTime;
}
export interface PairingStatusResult {
  state: PairingState;
  expires_at?: DateTime | null;
  device?: PairedDevice | null;
  request?: PairingRequest | null;
}
/** Which networks the daemon listens on besides loopback. */
export interface Exposure {
  /** This machine's Tailscale IPv4 address when Tailscale runs and the daemon could bind it. */
  tailscale_ip?: string | null;
  tailscale: boolean;
  listeners: string[];
  tailscale_installed?: boolean;
  tailscale_running?: boolean;
  tailscale_detail?: string | null;
  tailscale_dns_name?: string | null;
  magic_dns_enabled?: boolean;
  https_certs_enabled?: boolean;
  tailscale_mode?: TailscaleAccessMode;
  tailscale_serve_url?: string | null;
  tailscale_serve_port?: number | null;
}
export interface ExposureSetParams {
  tailscale: boolean;
  mode?: TailscaleAccessMode | null;
}
export interface TokenInfo {
  id: string;
  label: string;
  scopes: Scope[];
  created_at: DateTime;
  last_used_at?: DateTime | null;
  revoked: boolean;
  role?: ClientRole | null;
  expires_at?: DateTime | null;
  allowed_machines?: string[] | null;
  allowed_projects?: string[] | null;
}

export interface StepUpRequestResult {
  challenge_id: string;
  code: string;
  expires_at: DateTime;
}

export interface StepUpConfirmParams {
  challenge_id?: string | null;
  code?: string | null;
  token_id?: string | null;
  ttl_secs?: number | null;
}

export interface StepUpConfirmResult {
  token_id: string;
  expires_at: DateTime;
}
export interface ProjectsBrowseResult {
  path: string;
  parent: string | null;
  directories: { name: string; path: string }[];
  has_more: boolean;
}

/** Method name → [params, result]. The single place typed calls are derived from. */
export interface QueuedMessage {
  id: MessageId;
  thread_id: ThreadId;
  message: UserMessage;
  /** Paused by the person: dispatch skips it, later follow-ups still send. Absent means not paused. */
  paused?: boolean;
  /** Held because its model cannot see images; attached by the client from `queue.list`'s `blocked`, never stored. */
  blocked_reason?: string;
}

/** A steer into a thread's running turn. With `expected_turn_id` set, the daemon refuses it
 * before recording it (conflict problem, subject `steer_turn_ended`) when that turn is no
 * longer running, instead of letting it become a follow-up ahead of the client's queued
 * order; the client then queues it behind its follow-ups. Absent behaves as always. An
 * older daemon ignores the unknown field; on `queue.add` it is likewise ignored. */
export interface ThreadsSteerParams {
  id: MessageId;
  thread_id: ThreadId;
  message: UserMessage;
  expected_turn_id?: TurnId;
}

/** One queued message the daemon is holding, and why. */
export interface QueueBlocked {
  message_id: MessageId;
  reason: string;
}

/** Why a thread's queued follow-ups are paused. */
export type QueueHoldReason = "stopped" | "failed" | "usage_limit";

/** One thread's paused queue (`queue.list`'s `holds`): the latest turn
 * stopped, failed, or hit a usage limit, and the queue waits until the
 * person resumes it (`queue.resume`), sends manually, or empties it. The
 * daemon derives it from the latest turn's settlement, so it survives
 * reload; clients only render it. `turn_id` is the acknowledgement key. */
export interface QueueHold {
  thread_id: ThreadId;
  turn_id: TurnId;
  reason: QueueHoldReason;
}

/** A confirmed edit lock on one queued follow-up: the session that took
 * it and the queue version naming that row's incarnation on its machine.
 * The unlock resend after a dropped connection carries exactly this. */
export interface QueueEditReceipt {
  thread_id: ThreadId;
  id: MessageId;
  session_id: Uuid;
  queue_version: string;
}

// ---- machine network (ADE-86; mirrors crates/koko-protocol/src/network.rs) ----

export const NETWORK_PROTOCOL = 1;
export const NETWORK_CHANGED_NOTIFICATION = "network.changed";
export const NETWORK_MACHINE_CHANGED_NOTIFICATION = "network.machine.changed";

/** Feature names a daemon lists in `DaemonInfo.features` and `peer.presence`. */
export const NETWORK_FEATURES = {
  network: "network.v1",
  spacesSync: "spaces.sync.v1",
  relay: "relay.v1",
  delegateRemote: "delegate.remote.v1",
  toolsForward: "tools.forward.v1",
  fork: "fork.v1",
  move: "move.v1",
  filesPush: "files.push.v1",
  /** `peer.assets.*`: stages a queued send's attachments before delivery; without it the message travels alone, naming them. */
  assetsPush: "assets.push.v1",
  clipboard: "clipboard.v1",
  ports: "ports.v1",
  settingsFanout: "settings.fanout.v1",
  notesFederated: "notes.federated.v1",
  secretsStore: "secrets.store.v1",
  loginBroker: "login.broker.v1",
  update: "update.v1",
  updateProgress: "update.progress.v1",
  /** A desktop app's machine updates the app when asked (ADE-125); older ones answer "Updates with the app". */
  appUpdate: "update.app.v1",
  /** Another member can ask this machine to update its harnesses (`peer.harness_updates.run`). */
  harnessUpdate: "harness.update.v1",
  group: "group.v1",
  /** The relay serves ticket pages (`network.relay_page.open`) to a web view that cannot send the relay header. */
  relayPage: "relay.page.v1",
  /** The machine keeps the schedules that run on it (`schedules.move`, `peer.schedules.adopt`); older ones are asked to start runs. */
  schedulesHome: "schedules.home.v1",
  /** The home machine can ask this machine to stop, archive or delete a schedule's session threads (#301). */
  schedulesSessions: "schedules.sessions.v1",
  /** The machine takes Pals moved from another member (`pals.move`, `peer.pals.adopt`, #248). */
  palsTransfer: "pals.transfer.v1",
} as const;

/** Scopes only a daemon-to-daemon grant carries, never a device token. */
export type MachineScope =
  | "machine_peer"
  | "machine_relay"
  | "machine_delegate"
  | "machine_tools"
  | "machine_terminals"
  | "machine_files"
  | "machine_clipboard"
  | "machine_clipboard_auto"
  | "machine_ports"
  | "machine_settings"
  | "machine_secrets"
  | "machine_logins";

/** The `settings.network` section. */
export interface NetworkSettings {
  /** Missing on older daemons; an old saved off switch is preserved. */
  configured?: boolean;
  /** "Connect to your other machines". Off until the user turns it on. */
  enabled: boolean;
  /** The fixed port the Tailscale listener binds; the daemon tries the next six when it is taken. */
  port: number;
  /** "Keep this machine reachable when Koko is closed": start the daemon at login while in a network. Per machine. Absent on older daemons. */
  keep_reachable?: boolean;
  keep_network_data?: boolean;
  trusted_relays?: string[];
}

/** A machine's id: the daemon's `environment_id`. */
export type MachineId = string;

/** What makes two checkouts the same logical project on different machines. */
export interface RepoIdentity {
  /** The smallest hash in `git rev-list --max-parents=0 HEAD`. */
  root_commit?: string | null;
  /** Every root commit, sorted: checkouts sharing any one are the same repository. Absent from older daemons and shallow clones. */
  root_commits?: string[];
  /** The `origin` URL as `host/owner/repo`: lowercase, no scheme, user or `.git`. */
  remote?: string | null;
}

/** One member repository of a group project, by name and identity. */
export interface GroupRepo { name: string; repo: RepoIdentity }
/** A member repository a group thread works in, and the commit that holds its work. */
export interface GroupMemberWork {
  /** The member's path in the sender's group folder ("." is the group folder's own repository). */
  path: string;
  name: string;
  repo: RepoIdentity;
  commit?: string | null;
}
/** What a group project's thread carries to another machine: the receiver needs a group of exactly `repos`. */
export interface GroupWork { repos: GroupRepo[]; members: GroupMemberWork[]; lineage?: string | null }

/** What `projects.repo_identity` stores: a single project has `repo`; a group also has `repos`. */
export interface ProjectRepoIdentity {
  repo?: RepoIdentity | null;
  repos?: RepoIdentity[];
  /** A group's last identity of each member, by member path, kept while a member's folder is missing. */
  members?: Record<string, RepoIdentity>;
}

export interface MachineDescriptor {
  machine_id: MachineId;
  name: string;
  os: string;
  /** Ed25519 public key, standard base64. */
  signing_key: string;
  /** X25519 public key, standard base64. */
  sealing_key: string;
  ts_node_id?: string | null;
  ts_name?: string | null;
  port?: number | null;
}

export type JoinVia = "auto" | "found" | "code" | "migrate";
export type RemoveReason = "user" | "stolen" | "rejoin";

export type OpKind =
  | { kind: "genesis"; owner_login: string; tailnet: string; machine: MachineDescriptor }
  | { kind: "add"; machine: MachineDescriptor; via: JoinVia }
  | { kind: "remove"; machine_id: MachineId; ts_node_id?: string | null; reason: RemoveReason }
  | { kind: "set"; key: string; value: JsonValue }
  | { kind: "merge"; other_network_id: string; other_genesis: OpEnvelope }
  /** A kind this build does not know: kept, verified and gossiped, otherwise ignored. */
  | { kind: string };

/** The signed JSON body of an operation, parsed. */
export type OpBody = {
  v: number;
  network_id: string;
  at: DateTime;
  lamport: number;
} & OpKind;

/** An operation as stored and sent. `body` is the exact signed JSON text. */
export interface OpEnvelope {
  /** `sha256(body)`, lowercase hex. */
  id: string;
  body: string;
  signer: MachineId;
  /** Ed25519 signature, standard base64. */
  signature: string;
}

export type MachineStatus = "online" | "relaying" | "offline" | "paused";

export interface HarnessSummary {
  kind: ProviderKind;
  available: boolean;
  signed_in?: boolean | null;
  version?: string | null;
}

/** One member as Settings → Machines shows it. */
export interface MachineCard {
  update?: DaemonUpdate | null;
  machine_id: MachineId;
  name: string;
  os: string;
  arch?: string | null;
  ts_name?: string | null;
  /** The machine's Ed25519 signing key, standard base64; a client pins it before it trusts a route. */
  signing_key?: string | null;
  status: MachineStatus;
  is_self?: boolean;
  version?: string | null;
  network_protocol?: number;
  features?: string[];
  last_seen_at?: DateTime | null;
  /** The member relaying to this machine when `status` is `relaying`. */
  relay_via?: MachineId | null;
  /** The share of the last 7 days this machine was reachable (0–1). Absent until a day has been sampled, and on older daemons. */
  online_ratio_7d?: number | null;
  /** Learned by the serving daemon: online less than about 22 hours on most recent days. Absent when false. */
  often_offline?: boolean;
  harnesses?: HarnessSummary[];
  /** The machine's local IANA time zone, from its presence (#732). Absent on older daemons. */
  time_zone?: string | null;
  /** Capability name (`delegate`, `files`, ...) to whether the machine this card is served from may use it. */
  allow?: Record<string, boolean>;
  added_by?: MachineId | null;
  added_via?: JoinVia | null;
  added_at?: DateTime | null;
}

/** `add`: one click; `code`: enter the code shown on the machine; `merge`: it is in another network of the owner. */
export type FoundAction = "add" | "code" | "merge";

export interface FoundMachine {
  /** Opaque id for `network.add` and `network.merge`. */
  found_id: string;
  name: string;
  machine_id?: MachineId | null;
  os?: string | null;
  ts_name?: string | null;
  version?: string | null;
  action: FoundAction;
  other_network_id?: string | null;
}

export interface TailscaleState {
  installed: boolean;
  running: boolean;
  issue?: 'missing' | 'unresponsive' | 'stopped' | 'sign_in' | 'approval' | 'starting' | 'offline' | 'unknown' | null;
  self_ip?: string | null;
  self_name?: string | null;
  tailnet?: string | null;
  login_name?: string | null;
  listening_port?: number | null;
  lock_enabled?: boolean | null;
  detail?: string | null;
}

/** Work waiting to reach machines that are offline or paused. */
export interface OutboxSummary {
  queued: number;
  failed: number;
}

export interface BrokerInfo {
  machine_id: MachineId;
  name?: string | null;
  reachable: boolean;
}

/** Everything Settings → Machines needs, in one call. */
export interface NetworkSetupCandidate {
  node_id: string;
  name: string;
  address: string;
  online: boolean;
}

export interface NetworkStatus {
  /** Guarded setup is supported only when this field is present. */
  configured?: boolean | null;
  /** Discovery hints only, never authorization to run SSH commands. */
  setup_candidates?: NetworkSetupCandidate[];
  enabled: boolean;
  /** Absent on a lone machine. */
  network_id?: string | null;
  self_machine: MachineCard;
  /** Every member, this machine included. */
  members: MachineCard[];
  found: FoundMachine[];
  outbox: OutboxSummary;
  broker?: BrokerInfo | null;
  tailscale: TailscaleState;
  /** SHA-256 of the sorted operation ids. */
  digest?: string | null;
  /** This machine was removed from its network and can rejoin. */
  removed?: boolean;
  /** "Keep all machines on the same version": a member that sees a newer version updates itself when idle. */
  follow_updates?: boolean;
  /** "Keep this machine reachable when Koko is closed" and its login item. Absent on older daemons. */
  keep_reachable?: KeepReachableStatus | null;
}

/** What starts the daemon at login: Windows, macOS, Linux with and without a user systemd. */
export type LoginServiceKind = "task_scheduler" | "launch_agent" | "systemd_user" | "xdg_autostart";

export interface KeepReachableStatus {
  /** The setting, `settings.network.keep_reachable`. */
  enabled: boolean;
  /** The login item should exist now: the setting, the network and membership are all on. */
  wanted: boolean;
  /** Absent where Koko cannot register a login item. */
  kind?: LoginServiceKind | null;
  /** The login item is registered for this data folder. */
  registered: boolean;
  /** This daemon was started by the login item. */
  running: boolean;
  /** Another service (a remote install's) already starts the daemon; Koko leaves it alone. */
  external?: string | null;
  /** Why registering or removing the item failed, and what to do next. */
  error?: string | null;
  /** Problems with a service that starts the daemon, each with what to do next. */
  warnings?: string[];
}

export type RouteKind = "direct_tailnet" | "direct_advertised" | "ssh" | "relay";

/** One way to reach a machine. Routes are tried in order. */
export interface Route {
  kind: RouteKind;
  /** The base URL (`http`/`https`; the client derives `ws`/`wss`). */
  url: string;
  /** The member a `relay` route goes through. */
  via?: MachineId | null;
}

export interface NetworkAddResult {
  machine?: MachineCard | null;
  /** The target could not verify the clicker; use `network.join` with its code. */
  needs_code: boolean;
}

export interface NetworkCodeCreateResult {
  /** Six digits. */
  code: string;
  expires_at: DateTime;
  endpoints: string[];
  /** `koko://join?url=…&code=…&machine=<id>`. */
  qr: string;
}

export interface NetworkRemoveParams {
  machine_id: MachineId;
  /** "This machine might be lost or stolen". */
  stolen?: boolean;
  /** Machines this one added that the user also removes. */
  also_remove?: MachineId[];
}

export interface NetworkClientGrantResult {
  /** A long-lived device token for the machine. */
  token: string;
  scopes: Scope[];
  routes: Route[];
  /** The machine's Ed25519 signing key, standard base64, from the membership set. */
  signing_key?: string | null;
}

export interface NetworkUpdateAllResult {
  started: MachineId[];
  skipped: { machine_id: MachineId; reason: string }[];
}

/** `peer.update.start`: a member asks this machine to start its own self-update. */
export interface PeerUpdateStartParams {
  /** The version the caller wants this machine to reach. */
  version?: string | null;
}

export interface PeerUpdateStartResult {
  started: boolean;
  /** Why not, for the Machines page. */
  reason?: string | null;
}

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  /** A stable id such as `tailscale.running`. */
  id: string;
  status: DoctorStatus;
  title: string;
  next_step?: string | null;
  /** The peer a per-peer check is about. */
  machine_id?: MachineId | null;
}

/**
 * `network.relay_page.open`, asked of the relay member M: a short-lived address under
 * `/relay/<machine_id>/page/<ticket>/…` that serves one ticket page of `machine_id` (a preview, a
 * visual frame, an artifact preview) without the `X-Koko-Relay-Auth` header, so a web view can load it.
 */
export interface NetworkRelayPageOpenParams {
  /** The machine the page is on (B). Never the relay member itself. */
  machine_id: MachineId;
  /**
   * The page's ticket path on B: `/preview-proxy/<t>/…` or `/preview-files/<t>/…` (the whole ticket
   * subtree is served), or `/visual-frame/<t>` / `/artifact-preview/<t>` (that one document).
   */
  path: string;
}

export interface NetworkRelayPageOpenResult {
  /** The relay page ticket; give it back with `network.relay_page.close`. */
  ticket: string;
  /** Origin-relative path on M to load: `/relay/<machine_id>/page/<ticket>` followed by `path`. */
  path: string;
  /** The ticket root on M under which requests stay in the page (the WebView's scope). Ends with `/` for a subtree. */
  scope: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  generated_at: DateTime;
}

/** The operating system's memory-pressure level, where it reports one (macOS). */
export type MemoryPressure = "normal" | "warning" | "critical" | "unknown";

/** One agent's estimated share of the combined footprint; a shared server is grouped by provider. */
export interface MemoryContributor {
  thread_id?: ThreadId | null;
  title?: string | null;
  provider?: ProviderKind | null;
  shared?: boolean;
  bytes: number;
  processes: number;
}

/** What Koko itself is using, estimated per process and counted once each. */
export interface MachineMemory {
  pressure: MemoryPressure;
  warning: boolean;
  threshold_bytes: number;
  total_bytes?: number | null;
  desktop_bytes?: number | null;
  daemon_bytes?: number | null;
  agents_bytes?: number | null;
  terminals_bytes?: number | null;
  contributors?: MemoryContributor[];
}

export interface MachineLoad {
  cpu_percent: number | null;
  cpu_count: number;
  memory_total_bytes: number;
  memory_available_bytes: number;
  disk_total_bytes: number | null;
  disk_free_bytes: number | null;
  memory?: MachineMemory | null;
}

/** Per-machine data for the Machines page. Each machine serves it about itself. */
export interface MachineInfo {
  cpu?: { model: string; logical_cores: number } | null;
  gpu?: string[];
  mem?: { total_bytes: number } | null;
  harnesses?: HarnessSummary[];
  /** The identity of every project on the machine, for repo mapping. */
  projects?: RepoIdentity[];
}

// peer.* : daemon to daemon.

export interface PeerOpsSyncParams { digest: string; ids: string[] }
export interface PeerOpsSyncResult { digest: string; ids: string[]; ops: OpEnvelope[] }
export interface PeerPresence {
  update?: DaemonUpdate | null;
  version: string;
  network_protocol: number;
  features: string[];
  harnesses: HarnessSummary[];
  /** The machine's local IANA time zone (#732). Absent on older daemons. */
  time_zone?: string | null;
  load?: number | null;
  battery?: number | null;
  at: DateTime;
}
export type RelayStreamKind = "ws" | "http";
export interface PeerRelayOpenParams {
  stream_id: number;
  kind: RelayStreamKind;
  path: string;
  method?: string | null;
  headers?: [string, string][];
}
export interface PeerRelayDataParams { stream_id: number; data: string; credit?: number | null; text?: boolean }
export interface PeerRelayCloseParams { stream_id: number; reason?: string | null }

export type OriginKind =
  | { kind: "composer" }
  | { kind: "delegation"; task_id: string }
  | { kind: "tool_call" }
  | { kind: "fork" }
  | { kind: "move" };

/** Where work that another machine started came from. Only a daemon sets it, and it never changes. */
export interface Origin {
  machine_id: MachineId;
  machine_name: string;
  thread_id?: ThreadId | null;
  operation_id: Uuid;
  kind: OriginKind;
  permission_cap: PermissionMode;
  /** Machine ids, oldest first; at most one in v1. */
  hops?: MachineId[];
}

// ---- shared state across machines (S1 settings fan-out, S2 federated notes and tasks; design §9) ----

/** Ordered by `(at, lamport, machine_id)`: a later clock wins, the counter and then the machine id break ties. */
export interface SettingsStamp {
  at: string;
  lamport: number;
  machine_id: MachineId;
}
/** A field-level change to the shared settings; `null` clears an optional field. */
export interface SettingsPatch {
  stamp: SettingsStamp;
  fields: Record<string, unknown>;
}
export interface PeerSettingsPatchResult {
  applied: string[];
  stale: string[];
  unchanged: string[];
  refused: Record<string, string>;
}
export interface PeerSettingsGetResult {
  values: Record<string, unknown>;
  stamps: Record<string, SettingsStamp>;
}
export type SettingsMachineState = "reported" | "offline" | "unsupported" | "unreachable";
export interface SettingsMachineView {
  id: MachineId;
  name: string;
  is_self: boolean;
  state: SettingsMachineState;
}
export interface SettingsFieldValue {
  machine_id: MachineId;
  /** Absent when the machine did not report (offline, too old, no answer). */
  value?: unknown;
}
export interface SettingsFieldView {
  /** `default_provider`, `orchestration`, `providers.codex.model`, … */
  path: string;
  /** One entry per machine in `SettingsNetworkView.machines`, in the same order. */
  values: SettingsFieldValue[];
  /** The machines that reported do not all hold the same value: show **Mixed**. */
  mixed: boolean;
  /** Machines with a queued change for this field. */
  pending: MachineId[];
}
/** `settings.network_view`. */
export interface SettingsNetworkView {
  machines: SettingsMachineView[];
  fields: SettingsFieldView[];
}
export interface SettingsShareParams {
  /** Field path to its new value. Only shared fields. */
  fields: Record<string, unknown>;
  /** Machine ids or names; every other member when absent. */
  machines?: string[] | null;
}
export interface SettingsShareTarget {
  machine_id: MachineId;
  name: string;
  state: "queued" | "unsupported";
  outbox_id?: Uuid | null;
}
export interface SettingsShareResult {
  stamp: SettingsStamp;
  here: PeerSettingsPatchResult;
  machines: SettingsShareTarget[];
}

/** The `machine` argument that reads every online machine. */
export const MACHINE_ALL = "all";
export interface NotesListParams {
  /** `"all"`, or one machine's name or id. Absent: this machine only. */
  machine?: string | null;
}
export interface TaskItemsListParams {
  machine?: string | null;
}
/** The ids one machine contributed to a merged result, in the order it returned them. */
export interface FederationSection {
  machine_id: MachineId;
  machine_name: string;
  is_self: boolean;
  ids: Uuid[];
}
export type SkipReason = "offline" | "paused" | "unsupported" | "refused" | "timed_out" | "failed";
export interface FederationSkipped {
  machine_id: MachineId;
  machine_name: string;
  reason: SkipReason;
}
export interface Federation {
  sections: FederationSection[];
  skipped: FederationSkipped[];
  /** "satyamas offline; its notes are not included." */
  footer?: string | null;
}
export type PeerFederatedReadParams =
  | { read: "notes_list" }
  | { read: "notes_search"; query: string; limit?: number | null }
  | { read: "task_items_list" };
export interface PeerFederatedReadResult {
  notes_list?: NotesListResult | null;
  notes_search?: { results: { id: NoteId; snippet: string }[] } | null;
  task_items?: { tasks: TaskItem[] } | null;
}

// ---- machine utilities: sending files, forwarding ports (M4 / U1, U3; design §8.1, §8.3) ----

/** A send is at most this many bytes, all files together. */
export const MAX_PUSH_BYTES = 2 * 1024 * 1024 * 1024;
export const FILES_PROGRESS_NOTIFICATION = "files.progress";
export const FILES_RECEIVED_NOTIFICATION = "files.received";
export const PORTS_CHANGED_NOTIFICATION = "ports.changed";

/** Where a send lands on the other machine. */
export type PushDest =
  | { kind: "downloads" }
  | { kind: "project"; project: string; subdir?: string | null }
  /** A skill's folder in the target's skill homes (`skills.copy`). */
  | { kind: "skill"; name: string; homes: SkillHome[]; hash: string; replaces?: string[]; replaces_ordinary?: SkillOrdinaryReplace[] };

export interface FilesSendParams {
  project_id: ProjectId;
  /** The file or folder, relative to the project root. */
  path: string;
  /** The target machine, by id or name. */
  machine: string;
  dest?: PushDest | null;
}
export interface FilesSendResult {
  item: OutboxItem;
  files: number;
  bytes: number;
  /** Entries left out of a folder: symlinks, .git, credential folders and env files. */
  skipped: number;
}
export interface FilesProgress { item_id: Uuid; sent: number; total: number }
export interface FilesReceived {
  transfer_id: Uuid;
  from_machine: MachineId;
  from_name: string;
  name: string;
  files: number;
  bytes: number;
  dest_path: string;
  at: DateTime;
}
export interface PushEntry { path: string; size: number; sha256: string; executable?: boolean }
export interface PeerFilesBeginParams { transfer_id: Uuid; name: string; is_folder: boolean; dest: PushDest; entries: PushEntry[] }
export interface PeerFilesBeginResult { offsets: number[]; complete?: boolean; dest_path?: string | null }
export interface PeerFilesChunkParams { transfer_id: Uuid; index: number; offset: number; data: string }
export interface PeerFilesFinishResult { dest_path: string; files: number; bytes: number; skill?: SkillLanded | null }
export interface PeerAssetsBeginParams { asset_id: AssetId; name: string; media_type: string; size: number; sha256: string }
export interface PeerAssetsBeginResult { offset: number; complete?: boolean }
export interface PeerAssetsChunkParams { asset_id: AssetId; offset: number; data: string }
export interface PeerAssetsFinishResult { asset_id: AssetId; size: number }

// ---- user skills on every machine (ADE-86; skill_sync.rs) ----

/** The largest skill a copy carries, all its files together. */
export const MAX_SKILL_COPY_BYTES = 20 * 1024 * 1024;
/** A harness's user skill folder. */
export type SkillHome = "agents" | "claude" | "codex" | "cursor" | "opencode" | "pi" | "omp";
export const SKILL_HOMES: readonly SkillHome[] = ["agents", "claude", "codex", "cursor", "opencode", "pi", "omp"];
export interface SkillHomeInfo { home: SkillHome; path: string; exists: boolean }
/** One copy of a skill: its folder in one home. */
export interface SkillCopyInfo {
  home: SkillHome;
  path: string;
  /** SHA-256 over the copied files' paths and contents; equal hashes are the same skill. Absent when it can't be copied. */
  hash?: string | null;
  size: number;
  files: number;
  /** A link to this skill's copy in another home: that copy, not another one. */
  linked_to?: SkillHome | null;
  is_link?: boolean;
  /** What a copy leaves out: links, .git, node_modules, secret-looking files. */
  skipped?: string[];
  /** Why it can't be copied. */
  problem?: string | null;
}
export interface MachineSkill { name: string; display_name?: string | null; description?: string | null; copies: SkillCopyInfo[] }
/** A folder in a skill home with no SKILL.md: not a skill, but it occupies a name a copy could land on. */
export interface SkillOccupied { name: string; home: SkillHome; path: string; fingerprint: string }
/** The user's agreement to replace one ordinary folder, by home and the reviewed fingerprint. */
export interface SkillOrdinaryReplace { home: SkillHome; fingerprint: string }
export interface SkillInventory { homes: SkillHomeInfo[]; skills: MachineSkill[]; occupied?: SkillOccupied[]; os?: string }
export type SkillsMachineState = "reported" | "offline" | "unsupported" | "unreachable";
export interface SkillsMachineView {
  id: MachineId;
  name: string;
  is_self: boolean;
  state: SkillsMachineState;
  os?: string;
  homes?: SkillHomeInfo[];
  detail?: string | null;
}
export interface SkillOnMachine { machine_id: MachineId; copies: SkillCopyInfo[]; occupied?: SkillOccupied[] }
export interface SkillPending { machine_id: MachineId; outbox_id: Uuid; from: MachineId }
export interface SkillNetworkEntry {
  name: string;
  display_name?: string | null;
  description?: string | null;
  /** The machines that have it, in `SkillsNetworkView.machines` order. */
  machines: SkillOnMachine[];
  /** Distinct hashes, most common first. */
  versions: string[];
  differs: boolean;
  pending?: SkillPending[];
}
/** `skills.network_view`. */
export interface SkillsNetworkView { machines: SkillsMachineView[]; skills: SkillNetworkEntry[] }
export interface SkillCopyTarget {
  machine: string;
  /** Left empty: the homes it is in on the source. */
  homes?: SkillHome[];
  /** Hashes of the versions on this machine the user agreed to replace. */
  replaces?: string[];
  /** Ordinary folders on this machine the user agreed to replace, by home and fingerprint. */
  replaces_ordinary?: SkillOrdinaryReplace[];
}
/** Plugin declarations cross machines; installed files and credentials never do. */
export type PluginKind = "plugin" | "marketplace";
export interface PluginContents { hooks: number; mcp_servers: number; commands: number; agents: number; skills: number; extensions: number; npm_packages: string[]; notes: string[] }
export interface MachinePlugin { id: string; provider: ProviderKind; kind: PluginKind; name: string; marketplace: string | null; source: string | null; version: string | null; enabled: boolean | null; resources: Record<string, string[]>; contents: PluginContents; problem: string | null; fingerprint: string }
/** An ordinary folder where a plugin would land: no declaration, no plugin manifest. */
export interface PluginOccupied { provider: ProviderKind; id: string; path: string; fingerprint: string }
export interface PluginInventory { plugins: MachinePlugin[]; warnings: string[]; jobs: PluginCopyJob[]; occupied?: PluginOccupied[] }
export interface PluginsMachineView { id: MachineId; name: string; is_self: boolean; state: SkillsMachineState; inventory: PluginInventory | null; detail: string | null }
export interface PluginsNetworkView { machines: PluginsMachineView[] }
export interface PluginCopyTarget { machine: MachineId; replaces: string | null; replaces_ordinary?: string | null }
export interface PluginsCopyParams { provider: ProviderKind; id: string; from: MachineId | null; to: PluginCopyTarget[]; confirmed: string }
export interface PluginInstallRequest { operation_id: string; plugin: MachinePlugin; replaces: string | null; replaces_ordinary?: string | null }
export type PluginInstallState = "installed" | "already_there" | "configured" | "failed";
export interface PluginInstallResult { state: PluginInstallState; message: string; actual: MachinePlugin | null }
export interface PluginCopyOutcome { machine: MachineId; name: string; outbox_id: string | null; result: PluginInstallResult | null; error: string | null }
export interface PluginsCopyResult { targets: PluginCopyOutcome[] }
export interface PluginCopyJob { id: string; provider: ProviderKind; plugin_id: string; target: MachineId; state: OutboxState; result: PluginInstallResult | null; error: string | null }

export interface SkillsCopyParams { name: string; from?: string | null; from_home?: SkillHome | null; to: SkillCopyTarget[] }
export type SkillCopyState = "queued" | "done" | "unsupported" | "failed";
export type SkillPlaceAction = "written" | "replaced" | "same" | "linked";
export interface SkillPlaced { home: SkillHome; path: string; action: SkillPlaceAction; backup?: string | null }
export interface SkillLanded { name: string; hash: string; placed: SkillPlaced[] }
export interface SkillCopyOutcome {
  machine_id: MachineId;
  name: string;
  state: SkillCopyState;
  outbox_id?: Uuid | null;
  placed?: SkillPlaced[];
  error?: string | null;
}
export interface SkillsCopyResult {
  source: MachineId;
  name: string;
  hash: string;
  files: number;
  bytes: number;
  skipped?: string[];
  targets: SkillCopyOutcome[];
}
export interface SkillCopyPayload { name: string; from_home: SkillHome; homes: SkillHome[]; replaces?: string[]; replaces_ordinary?: SkillOrdinaryReplace[] }

/** `https`: also serve the forward as `https://localhost:<https_port>` with HTTP/2 (Fast mode) for Koko's web views. */
export interface PortsForwardParams { machine: string; remote_port: number; local_port?: number | null; https?: boolean; origin?: PortForwardOrigin }
/** Why a forward exists. `preview`: opened to show a page; it has a lease that the apps showing it renew (`ports.keep`), and
 *  it closes when the lease runs out. Absent (every forward of a daemon before 0.21.5) means `manual`: it stays until someone
 *  stops it. */
export type PortForwardOrigin = 'manual' | 'preview'
export interface PortForward {
  id: Uuid;
  machine_id: MachineId;
  machine_name: string;
  remote_port: number;
  local_port: number;
  connections: number;
  created_at: DateTime;
  /** The round trip to the machine when the forward opened, in milliseconds. */
  rtt_ms?: number;
  /** The machine can serve this forward over HTTP/2 (`https: true`). */
  https_available?: boolean;
  /** The HTTPS (HTTP/2) listener, once asked for. */
  https_port?: number;
  /** The PEM certificate that listener presents; only Koko's web views trust it, and only for its pages. */
  https_certificate?: string;
  /** Its SHA-256 fingerprint, lowercase hex of the DER. */
  https_certificate_sha256?: string;
  /** The member new connections travel through when it reaches the machine much faster than the direct route. */
  route_via?: PortRouteVia;
  /** A page load in progress over this forward, while it is still fetching. */
  loading?: PortLoad;
  /** `preview` for a preview's forward; absent for a manual one. */
  origin?: PortForwardOrigin;
}
export interface PortRouteVia { machine_id: MachineId; machine_name: string }
/** What a forward has fetched for the page loading now; `expected_bytes` is what its previous complete load transferred. */
export interface PortLoad { received_bytes: number; cached_bytes?: number; expected_bytes?: number; bytes_per_second: number; open_requests: number; elapsed_ms: number }
export interface PortsListResult { forwards: PortForward[] }
/** `ports.keep`: renew the lease of these preview forwards for 30 s; the result lists the ones renewed. */
export interface PortsKeepParams { ids: Uuid[] }
export interface PortsKeepResult { kept: Uuid[] }
export interface PeerPortsPrepareParams { forward_id: string; port: number; direct_version?: number }
export interface PeerPortsDirect { port: number; token: string; version?: number }
export interface PeerPortsPrepareResult { direct?: PeerPortsDirect }
export interface PeerPortsViaParams { forward_id: string; via: MachineId; drop?: boolean }
export interface PeerPortsViaResult { token?: string }
export interface PeerPortsHopParams { forward_id: string; target: MachineId; port: number }
export interface PeerPortsHopResult { port: number; token: string }
export interface PeerPortsHopCheckParams { caller: MachineId; forward_id: string; port: number }
export interface PeerPortsReleaseParams { forward_id: string }
export interface PeerPortsOpenParams { stream_id: number; port: number }

// ---- the clipboard between machines (M4 / U2; design §8.2) ----

/** The longest text one clipboard send or paste carries. */
export const MAX_CLIPBOARD_BYTES = 1024 * 1024;
export type ClipboardStore = "system" | "buffer";
export interface ClipboardSetParams { machine?: string | null; text: string }
export interface ClipboardSetResult { stored: ClipboardStore; bytes: number }
export interface ClipboardGetParams { machine?: string | null }
export interface ClipboardGetResult { text: string; source: ClipboardStore }
export interface ClipboardStatus { backend: ClipboardStore; auto: boolean; skipped: number }

// ---- remote delegation and the outbox (R1; design §6.2, §6.4) ----

export const OUTBOX_CHANGED_NOTIFICATION = "outbox.changed";
/** Days an outbox item waits for its machine before it expires (Retry queues it again). */
export const OUTBOX_EXPIRY_DAYS = 7;

export type OutboxKind =
  | "thread_create"
  | "thread_send"
  | "delegate"
  | "files_push"
  | "item_edit"
  | "settings_patch"
  | "secrets_put"
  | "fork"
  | "move"
  | "provision"
  | "plugin_install"
  | "skill_copy"
  | "schedule_report";
export type OutboxState = "queued" | "sending" | "delivered" | "failed" | "expired" | "cancelled";

/** One queued piece of work for another machine. */
export interface OutboxItem {
  id: Uuid;
  /** The key the target deduplicates on, so a delivery that is repeated runs once. */
  operation_id: Uuid;
  /** The machine the work is for. */
  target: MachineId;
  kind: OutboxKind;
  payload: unknown;
  /** Who started the work, for agent work. Stamped by the daemon. */
  origin?: Origin | null;
  state: OutboxState;
  attempts: number;
  next_attempt_at?: DateTime | null;
  last_error?: string | null;
  /** What the target answered, once delivered. */
  result?: unknown;
  created_at: DateTime;
  expires_at: DateTime;
  updated_at: DateTime;
}

export interface OutboxOp {
  kind: OutboxKind;
  payload: unknown;
  operation_id?: Uuid | null;
}

/** Where a delegation that runs on another machine stands, on the delegating machine. */
export type RemoteChildState = "pending" | "running" | "completed" | "failed" | "cancelled" | "unreachable";

export interface RemoteChild {
  task_id: Uuid;
  operation_id: Uuid;
  parent_thread_id: ThreadId;
  target: MachineId;
  remote_thread_id?: ThreadId | null;
  state: RemoteChildState;
  /** Stop was asked for and the target has not confirmed it yet. */
  stop_requested?: boolean;
  last_seq: number;
  title: string;
  provider?: ProviderKind | null;
  model?: string | null;
  info: DelegationInfo;
  /**
   * `info.completed_at` is the target's own time (the child was followed to its end). Otherwise an end time is the
   * delegating machine's (a cancel before delivery, an unreachable target, a failed delivery).
   */
  completed_at_from_target?: boolean;
  created_at: DateTime;
  updated_at: DateTime;
}

export interface PeerDelegateParams {
  operation_id: Uuid;
  task_id: Uuid;
  origin: Origin;
  parent_title: string;
  task: string;
  title?: string | null;
  role?: DelegationRole;
  provider?: ProviderKind | null;
  model?: string | null;
  effort?: string | null;
  permission_mode: PermissionMode;
  workspace?: DelegationWorkspace;
  owns?: string[];
  repo: RepoIdentity;
  project?: string | null;
  base_commit?: string | null;
  /** A group project's delegation: its repositories and, for a worktree, each member's base commit. */
  group?: GroupWork | null;
}

/** Run one Koko agent tool for an agent on another machine (forwarded tools, design §6.3). */
export interface PeerToolCallParams {
  tool: string;
  /** The tool's arguments, without `machine` and `project`. */
  args?: unknown;
  /** Where the call comes from. The target takes the machine from the session; `hops` must be exactly that machine. */
  origin: Origin;
  thread_title?: string;
  /** The repository the calling thread works in, so the target finds its checkout of it. */
  repo?: RepoIdentity | null;
  /** One of the target's projects by name, id or path. */
  project?: string | null;
  deadline_ms?: number | null;
}

export interface PeerToolCallResult {
  result: unknown;
  /** The inbound thread that recorded the call. */
  inbound_thread_id: ThreadId;
}

export interface PeerThreadArchiveInboundParams {
  thread_id: ThreadId;
}

export interface PeerDelegateResult {
  task_id: Uuid;
  thread_id: ThreadId;
  status: DelegationStatus;
  permission_mode: PermissionMode;
  project_name?: string | null;
  branch?: string | null;
}

export interface PeerDelegationView {
  task_id: Uuid;
  thread_id: ThreadId;
  title: string;
  provider: ProviderKind;
  model?: string | null;
  role: DelegationRole;
  workspace: DelegationWorkspace;
  status: DelegationStatus;
  result?: string | null;
  error?: string | null;
  files_touched?: string[];
  base_commit?: string | null;
  branch?: string | null;
  head_commit?: string | null;
  diffstat?: DiffStat | null;
  started_at: DateTime;
  completed_at?: DateTime | null;
  last_seq: number;
}

export interface PeerGitBundleParams { operation_id: Uuid; offset: number; total: number; data: string }
export interface PeerGitImportParams {
  operation_id: Uuid;
  total: number;
  sha256: string;
  commit: string;
  repo: RepoIdentity;
  project?: string | null;
  /** A member of a group: the identities of the group's repositories. */
  group_repos?: RepoIdentity[];
}

// Add a project to another machine (provisioning). A client calls `projects.provision*` on the SOURCE machine's
// connection; the source daemon sends the repository and env files to the target itself.
export const PROVISION_CHANGED_NOTIFICATION = "projects.provision.changed";
/** `tool_name` of the card "os-kdi doesn't have koko yet". `input` is a `ProvisionCardInput`. Answer
 * `{ decision: "submit", response: { path, env_files } }` or deny. */
export const PROJECT_PROVISION_TOOL = "koko_project_provision";
/** `data.needs` of a delegation, fork or move refused because the target has no checkout. */
export const NEEDS_PROJECT = "project";
export interface ProvisionMachine { id: MachineId; name: string; os: string; online: boolean }
export interface ProvisionRepo { path: string; remote?: string | null; branch?: string | null }
export interface ProvisionMember { path: string; target_path: string; present: boolean }
export interface ProvisionExisting { project_id: ProjectId; name: string; path: string }
export type PathState = "free" | "same_repo" | "not_empty" | "forbidden" | "unknown";
export interface PathCheck { state: PathState; path: string; message: string }
/** A git-ignored env file of the source project: its name and size only. */
export interface EnvFileCandidate { path: string; size: number; selected: boolean }
export interface ProjectsProvisionPlanParams { project_id: ProjectId; machine: string; path?: string | null }
export interface ProvisionPlan {
  project_id: ProjectId;
  project_name: string;
  kind?: ProjectKind;
  source: ProvisionMachine;
  target: ProvisionMachine;
  repos: ProvisionRepo[];
  /** The target's projects that already are this repository. */
  existing?: ProvisionExisting[];
  members?: ProvisionMember[];
  suggested_path?: string | null;
  target_home?: string | null;
  path_check?: PathCheck | null;
  env_files: EnvFileCandidate[];
  /** Why it cannot be done, in a sentence that says what to do. */
  blocked?: string | null;
}
export interface ProvisionChoice {
  /** A folder on the target; `~` is its home. Omit for the proposed one. */
  path?: string | null;
  /** Env files to copy; omit for every detected one. */
  env_files?: string[] | null;
}
export interface ProjectsProvisionParams extends ProvisionChoice { project_id: ProjectId; machine: string; operation_id?: Uuid | null }
export type ProvisionPhase = "queued" | "cloning" | "sending" | "importing" | "copying_env" | "done" | "failed" | "cancelled";
export interface ProvisionResult {
  /** The project as the target registered it. */
  project: Project;
  env_written: string[];
  env_kept: string[];
  cloned_from_remote: boolean;
}
export interface ProvisionStatus {
  operation_id: Uuid;
  item_id: Uuid;
  project_id: ProjectId;
  project_name: string;
  target: MachineId;
  target_name: string;
  path?: string | null;
  phase: ProvisionPhase;
  detail?: string | null;
  bytes_sent?: number;
  bytes_total?: number | null;
  error?: string | null;
  result?: ProvisionResult | null;
  updated_at: string;
}
export interface ProvisionCardInput {
  operation_id: Uuid;
  plan: ProvisionPlan;
  /** What waits for it: "delegate", "fork", "move" or "add". */
  then: string;
  reason?: string | null;
}
export interface PeerProvisionProbeParams { repos: RepoIdentity[]; members?: string[]; kind?: ProjectKind; name: string; path?: string | null }
export interface PeerProvisionProbe { os: string; home?: string | null; existing?: ProvisionExisting[]; members?: ProvisionMember[]; suggested_path: string; path_check: PathCheck }
export interface PeerProvisionPrepareParams {
  operation_id: Uuid; path: string; rel: string; repo: RepoIdentity; remote_url?: string | null; branch?: string | null; commit: string;
}
export interface PeerProvisionPrepareResult {
  state: "ready" | "existing" | "needs_bundle"; path: string; full?: boolean; cloned?: boolean; clone_error?: string | null;
}
export interface PeerProvisionImportParams {
  operation_id: Uuid; transfer_id: Uuid; path: string; rel: string; total: number; sha256: string; branch?: string | null; commit: string; remote_url?: string | null;
}
export interface PeerProvisionFinishParams {
  operation_id: Uuid; path: string; name: string; kind?: ProjectKind; members?: string[]; env_files?: { path: string; sealed: string }[]; cloned_from_remote?: boolean;
}

// Fork to a machine (F1, design §7.1).
export interface ThreadsForkNoteResult { note: string }
export interface ThreadsForkToMachineParams {
  thread_id: ThreadId;
  /** The target machine's name or id. */
  machine: string;
  /** Picks one of the target's projects when several have this repository. */
  project?: string | null;
  /** Also push the fork branch to origin. Off by default: the repository may be public. */
  push_origin?: boolean;
  /** The hand-off note the user edited; omit for the generated one. */
  handoff_note?: string | null;
  title?: string | null;
  provider?: ProviderKind | null;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  /** The target has no checkout yet: add the project there first (folder and env files), then go on. */
  provision?: ProvisionChoice | null;
  operation_id?: Uuid | null;
}
export interface ThreadsForkToMachineResult {
  operation_id: Uuid;
  /** The queued outbox item; its `result` is a PeerForkResult once delivered. */
  item: OutboxItem;
  target_name: string;
  branch: string;
  commit: string;
  handoff_note: string;
}
export interface PeerForkParams {
  operation_id: Uuid;
  origin: Origin;
  source_title: string;
  /** The source thread's tags; the fork starts with a copy. */
  tags?: string[];
  /** The source thread's persistent goal; the fork inherits a copy. */
  goal?: ThreadGoal | null;
  handoff_note: string;
  title?: string | null;
  repo: RepoIdentity;
  project?: string | null;
  branch: string;
  commit: string;
  /** A group project's fork: every member's snapshot. */
  group?: GroupWork | null;
  provider: ProviderKind;
  provider_chosen?: boolean;
  model?: string | null;
  effort?: string | null;
  permission_mode: PermissionMode;
}
export interface PeerForkResult {
  thread_id: ThreadId;
  machine_id: MachineId;
  project_name?: string | null;
  branch: string;
  provider: ProviderKind;
}

export interface InboundInfo { machine_id: MachineId; thread_id: ThreadId; title: string }
export type MoveState = "departing" | "departed" | "arrived";
/** A thread moved with "Continue on…" (design §7.2). */
export interface MoveInfo {
  state: MoveState;
  peer: MachineId;
  /** The target's name when the move started, for the banner while it is offline. */
  peer_name?: string;
  /** The thread that continues the work, once the target confirmed. */
  peer_thread_id?: ThreadId | null;
  /** While `departing`: when the lease ends unless it is renewed. */
  lease_until?: DateTime | null;
  operation_id: Uuid;
  branch?: string | null;
  commit?: string | null;
  /** The commit went out and no answer came back: the target may or may not have the thread. */
  uncertain?: boolean;
}

// Continue on another machine (F2, design §7.2).
export interface ThreadsMoveToMachineParams {
  thread_id: ThreadId;
  /** The target machine's name or id. */
  machine: string;
  project?: string | null;
  handoff_note?: string | null;
  title?: string | null;
  provider?: ProviderKind | null;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode | null;
  /** The target has no checkout yet: add the project there first (folder and env files), then go on. */
  provision?: ProvisionChoice | null;
  operation_id?: Uuid | null;
}
export interface ThreadsMoveToMachineResult {
  operation_id: Uuid;
  /** The queued outbox item; Retry and Keep here are `outbox.retry` and `outbox.cancel` on it. */
  item: OutboxItem;
  target_name: string;
  handoff_note: string;
}
export type MoveAbandonOutcome = "released" | "completed" | "nothing" | "stale";
export interface ThreadsMoveAbandonParams { thread_id: ThreadId; operation_id?: Uuid | null; force?: boolean }
export interface ThreadsMoveAbandonResult { outcome: MoveAbandonOutcome }

// ---- Koko Pals (#248) ----

export type PalId = string;
export const PALS_CHANGED_NOTIFICATION = "pals.changed";
export const MEMORY_CHANGED_NOTIFICATION = "memory.changed";
/** The tool Pal sessions use for memory; a reply's "Remembered" and "Read N memories" lines come from its calls. */
export const PAL_MEMORY_TOOL = "koko_memory";
export const PAL_NAME_MAX_CHARS = 200;
export const PAL_DESCRIPTION_MAX_CHARS = 2000;
export const PAL_SOUL_MAX_CHARS = 12000;
export const PAL_USER_CONTEXT_MAX_CHARS = 12000;
export const PAL_SYSTEM_PROMPT_MAX_CHARS = 12000;
export const PAL_AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const MEMORY_BODY_SOFT_BYTES = 2048;
export const MEMORY_BODY_HARD_BYTES = 8192;
export const MEMORY_INDEX_SOFT_BYTES = 4096;
export const MEMORY_INDEX_HARD_BYTES = 12288;
export const MEMORY_TITLE_MAX_CHARS = 100;

export type PalStatus = "active" | "paused" | "error" | "archived" | "deleting";
export type PalAvatar =
  | { kind: "preset"; id: string }
  | { kind: "emoji"; emoji: string }
  | { kind: "image"; revision: number };
export interface PalModel { provider?: ProviderInstance | null; model?: string | null; effort?: string | null }
export interface PalCapabilities {
  memory: boolean;
  tasks: boolean;
  automations: boolean;
  own_skills: boolean;
  /** May use the browser tools while browser use is on. Absent from daemons without browser use. */
  browser?: boolean;
  model: PalModel;
}
export interface PalProfile {
  name: string;
  description: string;
  avatar: PalAvatar;
  hue?: number | null;
  soul: string;
  user_context: string;
  system_prompt: string;
  capabilities: PalCapabilities;
}
export type PalAttentionReason = "blocked" | "missing_config" | "auth" | "quota";
export interface PalAttention { reason: PalAttentionReason; message: string; at: string }
export interface PalHeartbeat {
  revision: number
  enabled: boolean
  interval_minutes: number
  quiet_start: number
  quiet_end: number
  next_at: string | null
  intentions: { id: string; text: string; due: string; expires: string }[]
  history: { at: string; outcome: string; tokens: number }[]
  message: { id: string; thread_id: string; at: string; text: string; reason: string } | null
  month_tokens: number
  preview: string
}
export type HeartbeatAction =
  | { action: "configure"; enabled: boolean; interval_minutes: number; quiet_start: number; quiet_end: number }
  | { action: "remember"; text: string }
  | { action: "forget" | "dismiss" | "later"; id: string }
  | { action: "run" }
export interface Pal {
  heartbeat?: PalHeartbeat
  id: PalId;
  profile: PalProfile;
  version: number;
  status: PalStatus;
  built_in?: boolean;
  hidden?: boolean;
  pinned?: boolean;
  canonical_thread_id?: ThreadId | null;
  thread_ids?: ThreadId[];
  /** The hidden conversation its nightly learning review runs in; left out of the Pal's marks. */
  review_thread_id?: ThreadId | null;
  /** Consultation lane threads created when this Pal is tagged in regular threads. */
  consultation_thread_ids?: ThreadId[];
  home_dir: string;
  attention?: PalAttention | null;
  created_at: string;
  updated_at: string;
  last_activity_at?: string | null;
}
export interface PalPreset { id: string; name: string; description: string; avatar: PalAvatar; hue?: number | null; soul: string }
export interface PalsChangedNotification { pal_id?: PalId | null; deleted?: boolean }
export interface PalsListResult { pals: Pal[]; presets: PalPreset[] }
export interface PalIdParams { pal_id: PalId }
export interface PalsCreateParams {
  name: string;
  description?: string;
  avatar?: PalAvatar | null;
  hue?: number | null;
  soul?: string;
  user_context?: string;
  capabilities?: PalCapabilities | null;
  /** Apply a draft from `pals.drafts.create`. */
  draft_id?: string | null;
}
export interface PalsUpdateParams {
  pal_id: PalId;
  expected_version: number;
  name?: string;
  description?: string;
  avatar?: PalAvatar;
  hue?: number;
  soul?: string;
  user_context?: string;
  system_prompt?: string;
  capabilities?: PalCapabilities;
}
export interface PalsSetFlagsParams { pal_id: PalId; hidden?: boolean; pinned?: boolean }
export type PalLifecycleAction = "pause" | "resume" | "restart";
export interface PalsLifecycleParams { pal_id: PalId; action: PalLifecycleAction }
export interface PalsDeleteParams { pal_id: PalId; confirm: boolean; keep_threads?: boolean }
export interface PalsOpenResult { pal: Pal; thread_id: ThreadId }
export interface PalsAvatarSetParams { pal_id: PalId; expected_version: number; mime: string; data_base64: string }
export interface PalAvatarImage { mime: string; data_base64: string; revision: number }
export type PalVersionSource = "create" | "edit" | "folder" | "duplicate";
export interface PalVersionSummary { version: number; source: PalVersionSource; created_at: string }
export interface PalVersionsResult { versions: PalVersionSummary[] }

export interface ThreadPalMention {
  pal_id: PalId;
  display_name: string;
}
export type PalConsultationStatus = "running" | "completed" | "stopped" | "failed";
export interface PalConsultationToolActivity {
  id: string;
  name: string;
  summary: string;
  completed?: boolean;
  is_error?: boolean;
}
export interface ThreadsPalStopParams {
  thread_id: ThreadId;
  consultation_id?: string | null;
}
export interface ThreadsPalStopResult {
  stopped_ids?: string[];
}
export interface ThreadsPalRetryParams {
  thread_id: ThreadId;
  consultation_id: string;
}
export interface ThreadsPalRetryResult {
  consultation_id: string;
}

/** `project` is the project memory experiment: only from a daemon that has it. */
export type MemoryScope = { kind: "user" } | { kind: "pal"; pal_id: PalId } | { kind: "project"; project_id: ProjectId };
export type MemoryType = "user" | "feedback" | "project" | "reference";
/** A rule the user gave, a decision, a command that failed and how it was fixed, or finished work. */
export type ProjectMemoryKind = "preference" | "decision" | "fix" | "goal";
export interface ProjectMemoryDetails {
  kind: ProjectMemoryKind;
  /** Koko's rules wrote it from a chat; otherwise an agent or the user did. */
  automatic: boolean;
  /** The chat it came from, which may be gone. */
  thread_id?: ThreadId;
  /** How many older versions it replaced. */
  replaces: number;
}
export interface MemoryEntrySummary { name: string; type: MemoryType; title: string; description: string; updated_at: string; /** Only on an entry of a project's memory. */ project?: ProjectMemoryDetails }
export interface MemoryEntry extends MemoryEntrySummary { body: string }
export interface MemoryScopeInfo { scope: MemoryScope; label: string; entries: number; index_bytes: number; enabled: boolean }
export interface MemoryScopesResult { scopes: MemoryScopeInfo[] }
export interface MemoryListParams { scope: MemoryScope }
export interface MemoryListResult { entries: MemoryEntrySummary[] }
export interface MemoryReadParams { scope: MemoryScope; name: string }
export interface MemoryUpdateParams {
  scope: MemoryScope;
  name: string;
  title: string;
  body: string;
  expected_updated_at?: string | null;
  force?: boolean;
}
export interface MemoryDeleteParams { scope: MemoryScope; name: string; expected_updated_at?: string | null; force?: boolean }
export interface MemoryClearParams { scope: MemoryScope; confirm: boolean }
export interface MemorySearchParams { scope?: MemoryScope | null; query: string; limit?: number | null }
export interface MemorySearchHit extends MemoryEntrySummary { scope: MemoryScope; snippet: string; score: number }
export interface MemorySearchResult { hits: MemorySearchHit[] }
export interface MemoryChangedNotification { scope: MemoryScope; name?: string | null }

export type PalGroupId = string;
export const PAL_GROUPS_CHANGED_NOTIFICATION = "pals.groups.changed";
export const PAL_GROUP_MIN_MEMBERS = 1;
export const PAL_GROUP_MAX_MEMBERS = 6;
export const PAL_GROUP_NAME_MAX_CHARS = 40;
export const PAL_GROUP_MESSAGE_MAX_CHARS = 8000;
export const PAL_GROUP_PROMPT_MAX_CHARS = 8000;
export const PAL_GROUP_PAGE_SIZE = 100;
/** A Pal reply that is exactly this (or empty) means it stayed quiet; hide streamed text while it is a prefix of it. */
export const PAL_GROUP_NO_REPLY = "NO_REPLY";
export type PalGroupReplyMode = "all" | "mentioned";
export type PalGroupSpeakingMode = "auto" | "sequential";
export type PalGroupMemberStatus = "active" | "inactive";
export interface PalGroupBotSettings { model?: PalModel | null }
export interface PalGroupMember { pal_id: PalId; status?: PalGroupMemberStatus; settings?: PalGroupBotSettings }
export interface PalGroupRound {
  id: string;
  responders: PalId[];
  speaking: PalId[];
  /** The conversation each of them answers in, in the order of `speaking`. Absent from older daemons. */
  speaking_threads?: ThreadId[];
  posted: number;
  started_at: string;
  /** 0 for a round the user started; n for the nth round "Keep talking" added. */
  auto_round?: number;
}
export type PalGroupAuthor = { kind: "user" } | { kind: "pal"; pal_id: PalId } | { kind: "system" };
export type PalGroupMessageKind = "message" | "notice" | "round_end" | "plan" | "plan_end";
export type PalGroupNotice = "member_unavailable" | "member_failed" | "member_timeout" | "plan_failed" | "plan_stopped";
export interface PalGroupMessage {
  id: string;
  group_id: PalGroupId;
  seq: number;
  author: PalGroupAuthor;
  text?: string;
  /** Pals the message addresses; for a round end, the Pals of that round. */
  mentions?: PalId[];
  mention_all?: boolean;
  kind?: PalGroupMessageKind;
  notice?: PalGroupNotice | null;
  created_at: string;
  /** Files the user attached. */
  attachments?: PalGroupAttachment[];
  /** The plan a plan message, a step hand-off or a plan end belongs to. */
  plan_id?: string | null;
  /** Files a plan step made or changed, relative to the plan's folder. */
  files?: string[];
}
export interface PalGroup {
  id: PalGroupId;
  name: string;
  reply_mode?: PalGroupReplyMode;
  speaking_mode?: PalGroupSpeakingMode;
  members: PalGroupMember[];
  group_prompt?: string;
  created_at: string;
  updated_at: string;
  round?: PalGroupRound | null;
  last_message?: PalGroupMessage | null;
  /** The Pal who splits work into a plan; set, it is asked about each request to the whole group. */
  organizer_pal_id?: PalId | null;
  /** After a round, the same Pals go on by themselves for up to PAL_GROUP_KEEP_TALKING_MAX_ROUNDS more rounds. */
  keep_talking?: boolean;
  /** A plan's next step starts by itself once the current one finished. */
  auto_continue_plan?: boolean;
  /** The plan that is proposed, running or waiting. */
  plan?: PalGroupPlan | null;
  /** The organizer deciding whether to split the newest request. */
  planning?: PalId | null;
}
export interface PalGroupsChangedNotification { group_id: PalGroupId; seq?: number | null; deleted?: boolean }
export interface PalGroupsListResult { groups: PalGroup[] }
export interface PalGroupIdParams { group_id: PalGroupId }
export interface PalGroupsCreateParams {
  name: string;
  pal_ids: PalId[];
  reply_mode?: PalGroupReplyMode | null;
  speaking_mode?: PalGroupSpeakingMode | null;
  group_prompt?: string | null;
}
export interface PalGroupsUpdateParams {
  group_id: PalGroupId;
  name?: string;
  reply_mode?: PalGroupReplyMode;
  speaking_mode?: PalGroupSpeakingMode;
  group_prompt?: string;
  members?: PalGroupMember[];
  /** A member, or null for none. */
  organizer_pal_id?: PalId | null;
  keep_talking?: boolean;
  auto_continue_plan?: boolean;
}
export interface PalGroupsMessagesParams {
  group_id: PalGroupId;
  before_seq?: number | null;
  after_seq?: number | null;
  limit?: number | null;
}
export interface PalGroupsMessagesResult { messages: PalGroupMessage[]; has_more: boolean }
export interface PalGroupsSendParams {
  group_id: PalGroupId;
  text: string;
  mentions?: PalId[];
  mention_all?: boolean;
  client_id?: string | null;
  /** At most PAL_GROUP_ATTACHMENTS_MAX uploaded files; `text` may then be empty. */
  attachments?: PalGroupAttachment[];
  /** Ask the organizer to split this request into a plan. */
  split_work?: boolean;
}

// ---- Koko Pals: learning ----
// A Pal drafted from a description, the nightly learning review and the weekly memory tidy (#248).
export const PAL_DRAFT_DESCRIPTION_MAX_CHARS = 4000;
export const PAL_DRAFT_SKILLS_MAX = 8;
export interface PalsDraftsCreateParams {
  description: string;
  name?: string | null;
}
export interface PalDraftSkill {
  slug: string;
  name: string;
  description: string;
  steps: string;
}
export interface PalDraft {
  draft_id: string;
  expires_at: string;
  name: string;
  description: string;
  background: string;
  conversation_style: string;
  soul: string;
  avatar: PalAvatar;
  skills: PalDraftSkill[];
}
export type PalLearningJob = "review" | "tidy";
export type PalLearningOutcome = "running" | "updated" | "no_changes" | "failed";
export interface PalLearningRun {
  job: PalLearningJob;
  started_at: string;
  finished_at?: string | null;
  outcome: PalLearningOutcome;
  manual?: boolean;
  summary?: string | null;
}
export interface PalLearningState {
  pal_id: PalId;
  nightly_review: boolean;
  memory_enabled: boolean;
  weekly_tidy: boolean;
  running: boolean;
  last_review?: PalLearningRun | null;
  last_tidy?: PalLearningRun | null;
}
export interface PalsLearningSetParams {
  pal_id: PalId;
  nightly_review?: boolean | null;
  weekly_tidy?: boolean | null;
}
// ---- Koko Pals: packages and moves ----

/** The `format` every Pal package names. */
export const PAL_PACKAGE_FORMAT = "koko.pal";
export const PAL_PACKAGE_FORMAT_VERSION = 1;
/** A Pal package's file extension, without the dot. */
export const PAL_PACKAGE_EXTENSION = "kokopal";
/** Largest package file, in bytes of JSON text. */
export const PAL_PACKAGE_MAX_BYTES = 12 * 1024 * 1024;
export const PAL_TRANSFER_CARRY_OVER_MESSAGES = 80;
export const PAL_TRANSFER_CARRY_OVER_BYTES = 24 * 1024;

export interface PalPackageCapabilities { memory: boolean; tasks: boolean; automations: boolean; own_skills: boolean; browser?: boolean }
export interface PalPackageRoutine { name: string; prompt: string; timing: ScheduleTiming; time_zone?: string; enabled?: boolean }
export type PalGapKind = "memory" | "knowledge" | "skill" | "routine" | "avatar" | "conversation" | "user_context" | "profile";
/** Something an export, install, update or move could not carry, and why. */
export interface PalTransferGap { kind: PalGapKind; item: string; reason: string }
export interface PalPackageSkillInfo { slug: string; name: string; description?: string; files: number }
export interface PalPackageInstalled { pal_id: PalId; name: string; package_version: string }
/** What a package holds and asks for, read without installing it. */
export interface PalPackageSummary {
  package_id: string;
  package_version: string;
  format_version: number;
  name: string;
  description?: string;
  avatar?: PalAvatar | null;
  hue?: number | null;
  has_image?: boolean;
  soul_chars?: number;
  has_system_prompt?: boolean;
  includes_user_context?: boolean;
  capabilities: PalPackageCapabilities;
  skills?: PalPackageSkillInfo[];
  knowledge?: string[];
  memories?: number;
  routines?: PalPackageRoutine[];
  welcome?: string | null;
  file_count: number;
  content_bytes: number;
  installed?: PalPackageInstalled | null;
}
export interface PalsPackagesExportParams { pal_id: PalId; include_memory?: boolean; include_user_context?: boolean }
export interface PalsPackagesExportResult { file_name: string; package: string; summary: PalPackageSummary; gaps?: PalTransferGap[] }
export interface PalsPackagesInspectParams { package: string }
export interface PalsPackagesInstallParams { package: string }
export interface PalsPackagesInstallResult { pal: Pal; routines_added?: number; welcome?: string | null; gaps?: PalTransferGap[] }
export interface PalsPackagesUpdateParams { pal_id: PalId; package: string }
export interface PalsPackagesUpdateResult {
  pal: Pal;
  package_version: string;
  updated?: string[];
  kept?: string[];
  routines_added?: number;
  gaps?: PalTransferGap[];
}
export interface PalsMoveParams { pal_id: PalId; machine_id: string; expected_version: number }
export interface PalsMoveResult {
  machine_id: string;
  machine_name: string;
  pal_id: PalId;
  thread_id?: ThreadId | null;
  carried_messages?: number;
  kept_thread_id?: ThreadId | null;
  gaps?: PalTransferGap[];
}
// ---- Koko Pals: chat channels ----
// A Pal reached from Slack, Telegram or Discord. Tokens go in once through
// `pals.channels.set_secrets` and never come back: reads say only "set" or "missing".

export type PalChannelId = string;
export const PAL_CHANNELS_CHANGED_NOTIFICATION = "pals.channels.changed";
export const PAL_CHANNEL_LABEL_MAX_CHARS = 60;
export const PAL_CHANNEL_GUEST_LIMIT_MIN = 1;
export const PAL_CHANNEL_GUEST_LIMIT_DEFAULT = 5;
export const PAL_CHANNEL_GUEST_LIMIT_MAX = 50;
export type PalChannelProvider = "slack" | "telegram" | "discord";
export type PalChannelStatus = "connecting" | "connected" | "error" | "stopped";
export type PalChannelAudience = "owner" | "listed" | "anyone";
export type PalChannelGroupReplies = "mentioned" | "ambient";
export type PalChannelGuestAccess = "ask_owner" | "auto" | "same_as_owner";
export type PalChannelSecretState = "set" | "missing";
export interface PalChannelSecrets { bot_token: PalChannelSecretState; app_token?: PalChannelSecretState | null }
export interface PalChannel {
  id: PalChannelId;
  pal_id: PalId;
  provider: PalChannelProvider;
  label: string;
  enabled: boolean;
  status?: PalChannelStatus;
  status_reason?: string | null;
  bot_name?: string | null;
  owner_user_ids?: string[];
  audience?: PalChannelAudience;
  allowed_user_ids?: string[];
  allowed_chat_ids?: string[];
  group_replies?: PalChannelGroupReplies;
  guest_access?: PalChannelGuestAccess;
  guest_memory?: boolean;
  guest_reply_limit: number;
  secrets: PalChannelSecrets;
  created_at: string;
  updated_at: string;
}
export interface PalChannelsChangedNotification { channel_id?: PalChannelId | null; pal_id?: PalId | null; deleted?: boolean }
export interface PalChannelsListParams { pal_id?: PalId | null }
export interface PalChannelsListResult { channels: PalChannel[] }
export interface PalChannelIdParams { channel_id: PalChannelId }
export interface PalChannelsCreateParams {
  pal_id: PalId;
  provider: PalChannelProvider;
  label?: string | null;
  owner_user_ids?: string[];
}
export interface PalChannelsUpdateParams {
  channel_id: PalChannelId;
  label?: string;
  enabled?: boolean;
  owner_user_ids?: string[];
  audience?: PalChannelAudience;
  allowed_user_ids?: string[];
  allowed_chat_ids?: string[];
  group_replies?: PalChannelGroupReplies;
  guest_access?: PalChannelGuestAccess;
  guest_memory?: boolean;
  guest_reply_limit?: number;
}
export interface PalChannelsSetSecretsParams { channel_id: PalChannelId; bot_token?: string; app_token?: string }
export interface PalChannelTestResult { ok: boolean; bot_name?: string | null; problem?: string | null }
// ---- Koko Pals: group conversations ----
export const PAL_GROUP_ATTACHMENTS_MAX = 20;
export const PAL_GROUP_TURN_ATTACHMENTS_MAX = 40;
export const PAL_GROUP_PLAN_MAX_STEPS = 6;
export const PAL_GROUP_PLAN_TASK_MAX_CHARS = 80;
export const PAL_GROUP_KEEP_TALKING_MAX_ROUNDS = 3;
export interface PalGroupAttachment { asset_id: string; name: string; media_type: string; size?: number }
export type PalGroupPlanStatus = "proposed" | "running" | "waiting" | "done" | "cancelled";
export type PalGroupPlanStepStatus = "pending" | "running" | "done" | "failed";
export interface PalGroupPlanStep { pal_id: PalId; task: string; status?: PalGroupPlanStepStatus; pending_notes?: number }
export interface PalGroupPlan {
  id: string;
  group_id: PalGroupId;
  organizer_pal_id: PalId;
  request_seq: number;
  status?: PalGroupPlanStatus;
  current_step?: number | null;
  steps: PalGroupPlanStep[];
  work_dir?: string | null;
  created_at: string;
  updated_at: string;
}
export type PalGroupPlanAction = "start" | "dismiss" | "continue" | "retry" | "stop";
export interface PalGroupsPlanActParams { group_id: PalGroupId; plan_id: string; action: PalGroupPlanAction }
export type PalGroupPlanStepEdit = { kind: "remove" } | { kind: "reassign"; pal_id: PalId };
export interface PalGroupsPlanEditParams { group_id: PalGroupId; plan_id: string; position: number; edit: PalGroupPlanStepEdit }

export type SwarmMemberStatus = "working" | "waiting" | "killed";
export type SwarmFailureKind = "error" | "quota";
export interface SwarmMemberFailure {
  kind: SwarmFailureKind;
  text: string;
}
export interface SwarmMember {
  name: string;
  role: string;
  conversation_id: string;
  thread_id?: ThreadId;
  model?: string;
  status: SwarmMemberStatus;
  wake_mode?: string;
  workspace_mode?: string;
  steps?: number;
  posts?: number;
  unread?: number;
  last_read_seq?: number;
  last_post_seq?: number;
  last_post_time?: string;
  activity?: string;
  activity_kind?: string;
  failure?: SwarmMemberFailure;
  channels?: string[];
}
export interface SwarmMessage {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
  channel: string;
  mentions?: string[];
  all?: boolean;
  done?: boolean;
}
export interface SwarmChannel {
  name: string;
  topic?: string;
  created_by?: string;
  archived?: boolean;
}
export interface SwarmGoal {
  title: string;
  line?: string;
}
export interface SwarmPlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks?: string[];
}
export interface SwarmPlan {
  goal?: SwarmGoal;
  tasks?: Record<string, string>;
  threads?: SwarmPlanThread[];
}
export type SwarmAttentionKind = "error" | "quota" | "stuck" | "decision" | "failure" | "review" | "fyi";
export interface SwarmAttentionItem {
  id: string;
  kind: SwarmAttentionKind;
  member?: string;
  conversation_id?: string;
  thread_id?: ThreadId;
  text: string;
  detail?: string;
  since_ms?: number;
}
export interface SwarmOverviewWorkstream {
  id: string;
  title: string;
  owners?: string[];
  state: string;
  note?: string;
}
export interface SwarmOverviewItem {
  id: string;
  text: string;
}
export interface SwarmOverview {
  headline?: string;
  as_of_seq?: number;
  phase_label?: string;
  workstreams?: SwarmOverviewWorkstream[];
  milestones?: SwarmOverviewItem[];
  risks?: SwarmOverviewItem[];
}
export interface ThreadSwarmSnapshot {
  id: string;
  title: string;
  provider: ProviderKind;
  head?: number;
  created_at?: string;
  plan?: SwarmPlan;
  overview?: SwarmOverview;
  channels?: SwarmChannel[];
  members?: SwarmMember[];
  messages?: SwarmMessage[];
  attention?: SwarmAttentionItem[];
}
export interface ThreadsSwarmGetParams {
  thread_id: ThreadId;
  etag?: string;
}
export interface ThreadsSwarmGetResult {
  swarm?: ThreadSwarmSnapshot;
  unchanged?: boolean;
  etag?: string;
}

export interface Methods {
  "queue.add": [QueuedMessage, Record<string, never>];
  "queue.update": [QueuedMessage, Record<string, never>];
  "subagents.send": [QueuedMessage, SubagentMessage];
  "subagents.messages": [ThreadsInterruptParams, SubagentMessage[]];
  "subagents.send_to_parent": [SubagentMessageActionParams, SubagentMessage];
  "threads.steer": [ThreadsSteerParams, ThreadsSendResult];
  "threads.notes.get": [{ thread_id: ThreadId }, ThreadNotes];
  "threads.notes.set": [{ thread_id: ThreadId; text: string; expected_revision: number }, ThreadNotes];
  /** The thread's persistent goal, or `null` when none is set. */
  "threads.goal.get": [{ thread_id: ThreadId }, ThreadGoal | null];
  /** Set or edit the goal; `paused` pauses or resumes in the same edit. */
  "threads.goal.set": [
    { thread_id: ThreadId; text: string; paused?: boolean; expected_revision?: number },
    ThreadGoal,
  ];
  "threads.goal.clear": [{ thread_id: ThreadId; expected_revision?: number }, Empty];
  "threads.swarm.get": [ThreadsSwarmGetParams, ThreadsSwarmGetResult];
  "threads.recap.get": [{ thread_id: ThreadId }, ThreadRecapState];
  "threads.recap.generate": [{ thread_id: ThreadId }, ThreadRecapState];
  "threads.suggest_replies": [{ thread_id: ThreadId; provider: ProviderInstance; model: string; excerpt: string; lowercase?: boolean }, string[]];
  "threads.aside": [{ thread_id: ThreadId; question: string }, ThreadAsideAnswer];
  "notes.list": [NotesListParams, NotesListResult];
  "notes.get": [{ id?: NoteId | null; thread_id?: ThreadId | null }, { note?: Note | null }];
  "notes.create": [NotesCreateParams, Note];
  "notes.update": [NotesUpdateParams, Note];
  "notes.pin": [{ id: NoteId; pinned: boolean }, NoteSummary];
  "notes.move": [{ id: NoteId; scope: NoteScope; project_id?: ProjectId | null }, NoteSummary];
  "notes.delete": [{ id: NoteId }, NoteSummary];
  "notes.restore": [{ id: NoteId }, NoteSummary];
  "notes.purge": [{ id: NoteId }, Empty];
  "notes.search": [
    { query: string; limit?: number | null; machine?: string | null },
    { results: { id: NoteId; snippet: string }[]; federation?: Federation | null },
  ];
  "notes.tidy_offer": [{ project_id: ProjectId }, TidyOffer];
  "notes.tidy_snooze": [{ project_id: ProjectId }, TidyOffer];
  "notes.tidy_start": [{ project_id: ProjectId }, { thread_id: ThreadId; notes: number }];
  "mcp_gateway.get": [Empty, McpGatewayView];
  "mcp_gateway.set_enabled": [{ enabled: boolean }, McpGatewayView];
  "mcp_gateway.save_server": [
    { server: McpGatewayServer; previous_name?: string | null; found?: McpGatewayFoundRef | null },
    McpGatewayView,
  ];
  "mcp_gateway.remove_server": [{ name: string }, McpGatewayView];
  "mcp_gateway.check": [{ name: string }, McpGatewayServerView];
  "mcp_gateway.operations": [
    { server?: string | null; thread_id?: ThreadId | null; limit?: number | null },
    { operations: McpGatewayOperation[] },
  ];
  "mcp_gateway.found": [Empty, { servers: McpGatewayFoundServer[] }];
  "schedules.list": [{ project_id?: ProjectId | null }, { schedules: Schedule[]; time_zone: string; repo_problems?: RepoScheduleProblem[] }];
  "schedules.get": [
    { id: ScheduleId; run_limit?: number | null },
    { schedule: Schedule; runs: ScheduleRun[]; older_runs_exist?: boolean },
  ];
  "schedules.create": [ScheduleDraft, Schedule];
  "schedules.update": [{ id: ScheduleId; draft: ScheduleDraft }, Schedule];
  "schedules.set_enabled": [{ id: ScheduleId; enabled: boolean }, Schedule];
  /** Point a schedule that keeps its thread at another thread, or at none for a new kept thread. */
  "schedules.keep_thread": [{ id: ScheduleId; thread_id?: ThreadId | null; machine_id?: string }, Schedule];
  "schedules.delete": [{ id: ScheduleId; sessions?: ScheduleSessionsOnDelete }, SchedulesDeleteResult];
  "schedules.run": [{ id: ScheduleId }, ScheduleRun];
  /** Hand a schedule, with its run history, to the machine that should keep it; the result is its copy there. */
  "schedules.move": [{ id: ScheduleId; machine_id: string; draft?: ScheduleDraft | null }, Schedule];
  /** Let a shared schedule (#300) run on this machine, for exactly the content hash the person reviewed. */
  "schedules.approve": [{ id: ScheduleId; content_hash: string }, Schedule];
  /** Write a schedule made on this machine into its project's `.koko/schedules.json`; it stays approved here. */
  "schedules.share": [{ id: ScheduleId; key?: string }, Schedule];
  "schedules.mark_seen": [{ id: ScheduleId }, Schedule];
  "schedules.preview": [{ timing: ScheduleTiming; time_zone?: string; count?: number | null }, SchedulesPreviewResult];
  "tasks.items.list": [TaskItemsListParams, { tasks: TaskItem[]; federation?: Federation | null }];
  "tasks.items.get": [{ id?: TaskItemId | null; key?: string | null }, { task?: TaskItem | null }];
  "tasks.items.create": [TaskItemsCreateParams, TaskItem];
  "tasks.items.update": [TaskItemsUpdateParams, TaskItem];
  "tasks.items.delete": [{ id: TaskItemId }, Empty];
  "tasks.items.restore": [{ id: TaskItemId }, TaskItem];
  "tasks.items.send": [TaskItemsSendParams, { task: TaskItem; thread_id: ThreadId }];
  "tasks.items.send_batch": [TaskItemsSendBatchParams, TaskItemsSendBatchResult];
  "tasks.items.followup": [TaskItemsFollowupParams, { task: TaskItem; sent_to?: ThreadId | null }];
  "queue.list": [{ thread_id?: ThreadId }, { messages: QueuedMessage[]; blocked?: QueueBlocked[]; holds?: QueueHold[] }];
  "queue.remove": [
    { thread_id: ThreadId; id: MessageId },
    Record<string, never>,
  ];
  /** Move one queued follow-up one position past the neighbor it names; a stale anchor refuses with a typed problem. */
  "queue.move": [
    { thread_id: ThreadId; id: MessageId; anchor_id: MessageId },
    Record<string, never>,
  ];
  /** Merge a queued follow-up into the one directly before it; a changed queue refuses with a typed problem. */
  "queue.merge": [
    { thread_id: ThreadId; id: MessageId; into_id: MessageId },
    Record<string, never>,
  ];
  /** Take or renew this device's edit lock on a queued follow-up; the answer confirms the receipt. */
  "queue.edit_lock": [
    { thread_id: ThreadId; id: MessageId; session_id: Uuid },
    { queue_version: string },
  ];
  /** Release one edit session; a stale receipt changes nothing and answers `released: false`. */
  "queue.edit_unlock": [QueueEditReceipt, { released: boolean }];
  /** Resume a paused queue, acknowledging the settled turn that paused it; a stale turn id changes nothing. */
  "queue.resume": [{ thread_id: ThreadId; turn_id: TurnId }, Record<string, never>];
  /** Pause or resume one queued follow-up; idempotent, and a row already sending refuses. */
  "queue.set_paused": [{ thread_id: ThreadId; id: MessageId; paused: boolean }, Record<string, never>];
  /** Pin or unpin one message; idempotent, returns the thread's pins in transcript order. */
  "threads.pins.set": [
    { thread_id: ThreadId; message_id: MessageId; pinned: boolean },
    MessagePin[],
  ];
  /** Every device's manual unread marks on this machine. */
  "threads.unread.list": [Empty, ManualUnreadMark[]];
  /** Mark or clear this device's manual unread mark; clearing needs the
   * mark's token, a tokenless or stale receipt changes nothing. Returns
   * the whole list. */
  "threads.unread.set": [
    { thread_id: ThreadId; device_id: string; unread: boolean; token?: string },
    ManualUnreadMark[],
  ];
  "daemon.info": [Empty, DaemonInfo];
  "daemon.activity": [Empty, DaemonActivity];
  "daemon.drain": [DaemonDrainParams, DaemonDrainReport];
  "daemon.drain_cancel": [Empty, DaemonDrainReport];
  "storage.stats": [Empty, StorageStats];
  /** Pin borrowed draft attachments so reclaim keeps their files (#1877). */
  "assets.pin": [{ asset_ids: Uuid[] }, Empty];
  "storage.reclaim": [Empty, StorageReclaimStatus];
  "storage.worktrees": [{ project_id?: string }, StorageWorktreesResult];
  "storage.worktrees.free": [{ paths: string[]; project_id?: string }, StorageWorktreesFreeResult];
  "diagnostics.unrecognized": [Empty, UnrecognizedEvents];
  "diagnostics.clear": [Empty, Empty];
  "sessions.list": [{ provider: ProviderKind; query?: string; project_id?: ProjectId | null; cursor?: string | null }, SessionsListResult];
  "sessions.resume": [{ provider: ProviderKind; session_id: string; project_id?: ProjectId | null }, Thread];
  "sessions.scan_projects": [{ providers?: ProviderKind[] | null }, SessionsScan];
  "sessions.scan_get": [{ scan_id: string }, SessionsScan];
  "sessions.scan_cancel": [{ scan_id: string }, SessionsScan];
  "sessions.import_all": [{ roots: SessionsImportRoot[]; scan_id?: string | null }, SessionsImportJob];
  "sessions.import_get": [{ job_id: string }, SessionsImportJob];
  "sessions.import_cancel": [{ job_id: string }, SessionsImportJob];
  "providers.accounts.create": [{ kind: ProviderKind; name: string; directory?: string | null }, ProviderInstance];
  "providers.accounts.sign_in": [ProviderInstance, TerminalInfo];
  "providers.accounts.usage": [ProviderInstance, ProviderUsage];
  "providers.accounts.list": [{ kind?: ProviderKind | null; refresh?: boolean }, { accounts: AccountSummary[]; unfollowed_defaults?: UnfollowedDefault[] }];
  "providers.accounts.login.start": [AccountLoginStartParams, AccountLogin];
  "providers.accounts.login.get": [{ id: string }, AccountLogin];
  "providers.accounts.login.input": [{ id: string; code: string }, AccountLogin];
  "providers.accounts.login.cancel": [{ id: string }, AccountLogin];
  "providers.accounts.login.finish": [{ id: string; name: string; color?: string | null; make_default?: boolean }, ProviderInstance];
  /** Called on the daemon of the computer with the browser. A failure (port busy, no handoff) falls back to a code. */
  "providers.accounts.login.handoff": [LoginHandoffParams, LoginHandoffResult];
  "requests.login.handoff": [RequestsLoginHandoffParams, LoginHandoffResult];
  "providers.accounts.login.handoff.cancel": [LoginHandoffCancelParams, Empty];
  /** Sent to the thread's own daemon after the client opened the page itself, or when the user dismissed it. */
  "threads.browser.resolve": [{ thread_id: ThreadId; request_id: Uuid; outcome: BrowserOpenOutcome; opened_on?: string | null }, Empty];
  /** The address an opened page ended on, pasted when its redirect couldn't come back by itself. */
  "threads.browser.callback": [{ thread_id: ThreadId; request_id: Uuid; address: string }, LoginCallbackResult];
  /** Called on the daemon of the computer with the browser, before it opens a page whose redirect returns to the agent's machine. */
  "browser.handoff": [BrowserHandoffParams, LoginHandoffResult];
  "providers.accounts.update": [{ kind: ProviderKind; instance: string; name?: string | null; color?: string | null }, AccountSummary];
  /** `confirm_terminal` signs the terminal login (`default`) out; without it the daemon refuses that instance. */
  "providers.accounts.sign_out": [ProviderInstance & { confirm_terminal?: boolean }, AccountSummary];
  "accounts.offers": [Empty, AccountsOffersResult];
  "providers.accounts.remove": [ProviderInstance, Empty];
  "providers.accounts.catalog": [{ provider: ProviderInstance; project_id?: ProjectId | null; force_refresh?: boolean }, ProviderStatus];
  "threads.target.get": [{ thread_id: ThreadId }, ThreadTargetState];
  "threads.target.set": [{ thread_id: ThreadId; target: SessionTarget; inherit_account?: boolean }, ThreadTargetState];
  "threads.target.lapse_armed": [{ thread_id: ThreadId; armed_switch_id: string }, ThreadTargetState];
  "threads.permissions.apply": [{ thread_id: ThreadId }, Thread];
  /** Without a `provider` the daemon uses its suggested account (`accounts.shared.v1`). */
  "threads.switch_continue": [{ thread_id: ThreadId; provider?: ProviderInstance | null; message_id: MessageId }, ThreadsSendResult];
  "providers.list": [ProvidersListParams, ProvidersListResult];
  "picker.refusals": [{ provider: ProviderInstance; project_id?: string; session_id?: string }, PickerRefusals];
  "harness_updates.list": [Empty, { updates: HarnessUpdate[] }];
  "harness_updates.run": [{ kind: ProviderKind }, HarnessUpdate];
  "harness_updates.check": [Empty, HarnessUpdatesCheckResult];
  "harness_updates.cancel": [{ kind: ProviderKind }, HarnessUpdate];
  "harness_updates.run_all": [HarnessUpdatesRunAllParams, HarnessUpdatesRunAllResult];
  "helper_models.health": [Empty, HelperHealthResult];
  "daemon_update.status": [Empty, DaemonUpdate];
  "daemon_update.check": [Empty, DaemonUpdate];
  "daemon_update.run": [Empty, DaemonUpdate];
  "app_updater.attach": [AppUpdaterAttachParams, Empty];
  "app_updater.report": [AppUpdaterReportParams, Empty];
  "files.search": [FilesSearchParams, FilesSearchResult];
  "files.search_content": [FilesSearchContentParams, FilesSearchContentResult];
  "files.list": [FilesListParams, FilesListResult];
  "files.read": [FilesReadParams, FilesReadResult];
  "files.write": [FilesWriteParams, FilesWriteResult];
  "threads.files.read": [ThreadFileReadParams, FilesReadResult];
  "threads.files.write": [ThreadFileWriteParams, FilesWriteResult];
  "threads.files.resolve": [ThreadFilesResolveParams, ThreadFilesResolveResult];
  "threads.files.outside": [ThreadFileOutsideParams, ThreadFileOutsideResult];
  "threads.pdfs.get": [ThreadPdfParams, ThreadPdfResult];
  "threads.videos.get": [ThreadVideoParams, ThreadVideoResult];
  "skills.list": [SkillsListParams, SkillsListResult];
  "skills.read": [SkillsReadParams, SkillsReadResult];
  "threads.visuals.publish": [{ thread_id: ThreadId; html: string; title: string; height: number; await_answer?: boolean | null; answer_schema?: JsonValue | null; timeout_seconds?: number | null }, { visual: HtmlVisual }];
  "threads.visuals.snapshot": [{ thread_id: ThreadId; visual_id: Uuid; width: number; theme: JsonValue; lock?: JsonValue | null }, HtmlSnapshotResult];
  "threads.visuals.preview": [{ thread_id: ThreadId; html: string; width?: number; appearance?: "dark" | "light" }, { width: number; content_height: number; captured_height: number; console_messages: {level: string; text: string}[]; missing_images: string[]; screenshot: string }];
  "threads.visuals.read": [{ thread_id: ThreadId; visual_id: Uuid; max_bytes?: number | null }, { html: string; truncated?: boolean }];
  "threads.visuals.frame": [{ thread_id: ThreadId; visual_id: Uuid; max_bytes?: number | null }, { ticket: string }];
  "threads.visuals.revoke": [{ thread_id: ThreadId; ticket: string }, Record<string, never>];
  "threads.mcp_apps.frame": [{ thread_id: ThreadId; tool_call_id: string }, { ticket: string }];
  "threads.mcp_apps.tool": [{ thread_id: ThreadId; tool_call_id: string; name: string }, McpAppToolInfo];
  "threads.mcp_apps.call": [{ thread_id: ThreadId; tool_call_id: string; name: string; arguments: JsonValue }, JsonValue];
  "threads.mcp_apps.read": [{ thread_id: ThreadId; tool_call_id: string; uri: string }, JsonValue];
  "threads.mcp_apps.context": [{ thread_id: ThreadId; tool_call_id: string; content?: JsonValue[] | null; structured_content?: JsonValue | null }, Record<string, never>];
  "previews.server.open": [PreviewServerOpenParams, PreviewOpenResult];
  "previews.open": [{ thread_id: ThreadId; target: string; allow_folder?: boolean; proxy?: boolean }, PreviewOpenResult];
  "previews.close": [{ ticket: string }, Record<string, never>];
  "previews.probe": [{ url: string }, PreviewProbeResult];
  "previews.servers.list": [{ thread_id?: ThreadId | null }, PreviewServersListResult];
  "threads.artifacts.list": [{ thread_id: ThreadId; before_seq?: number | null; limit?: number }, { artifacts: ArtifactTool[]; next_before_seq: number | null }];
  "threads.artifacts.preview": [{ thread_id: ThreadId; path: string }, { ticket: string }];
  "threads.artifacts.read": [{ thread_id: ThreadId; path: string }, FilesReadResult];
  "integrations.list": [{ project_id: ProjectId; provider: ProviderKind }, IntegrationsCatalog];
  "integrations.change": [{ project_id: ProjectId; provider: ProviderKind; id: string; kind: IntegrationKind; scope?: string | null; action: IntegrationAction }, IntegrationChangeResult];
  "integrations.login": [{ thread_id: ThreadId; name: string }, TerminalInfo];
  "daemon.shutdown": [Empty, Empty];
  "projects.list": [{ refresh_git?: boolean }, ProjectsListResult];
  "projects.browse": [{ path?: string }, ProjectsBrowseResult];
  "access.pairing.create": [PairingCreateParams, PairingCreateResult];
  "access.pairing.status": [{ pairing_id: string }, PairingStatusResult];
  "access.pairing.approve": [{ pairing_id: string }, PairingStatusResult];
  "access.pairing.reject": [{ pairing_id: string }, PairingStatusResult];
  "access.pairing.cancel": [{ pairing_id: string }, PairingStatusResult];
  "access.exposure.get": [Empty, Exposure];
  "access.exposure.set": [ExposureSetParams, Exposure];
  "access.tokens.list": [Empty, { tokens: TokenInfo[] }];
  "access.tokens.revoke": [{ token_id: string }, Empty];
  "access.tokens.revoke_all": [{ except_self?: boolean }, { revoked: number }];
  "access.tokens.restore": [{ token_id: string }, Empty];
  "access.tokens.delete": [{ token_id: string }, Empty];
  "access.step_up.request": [{ reason?: string }, StepUpRequestResult];
  "access.step_up.confirm": [StepUpConfirmParams, StepUpConfirmResult];
  "projects.add": [ProjectsAddParams, Project];
  "projects.update": [ProjectsUpdateParams, Project];
  "projects.remove": [ProjectsRemoveParams, Empty];
  "projects.scan_repos": [ProjectsScanReposParams, ProjectsScanReposResult];
  "projects.members.status": [{ project_id: ProjectId }, ProjectsMembersStatusResult];
  "projects.members.retry": [{ project_id: ProjectId; copy_large?: boolean; shallow?: boolean }, Empty];
  "projects.members.cancel": [{ project_id: ProjectId; path: string }, Empty];
  "projects.members.dismiss": [{ project_id: ProjectId; path: string }, Empty];
  "projects.clone.start": [ProjectsCloneStartParams, ProjectClone];
  "projects.clone.list": [Record<string, never>, { clones: ProjectClone[] }];
  "projects.clone.cancel": [{ clone_id: string }, Empty];
  "projects.clone.retry": [{ clone_id: string; shallow?: boolean }, ProjectClone];
  "projects.clone.dismiss": [{ clone_id: string }, Empty];
  "projects.map": [{ project_id: ProjectId }, ProjectsMapResult];
  "projects.instructions.create": [{ project_id: ProjectId }, ProjectsInstructionsCreateResult];
  "projects.roots.preview": [ProjectsRootsPreviewParams, ProjectsRootsPreviewResult];
  "projects.roots.apply": [ProjectsRootsApplyParams, Project];
  "projects.locate_main": [ProjectsLocateMainParams, Project];
  "spaces.list": [Empty, SpacesListResult];
  "spaces.place": [SpacesPlaceParams, SpacesListResult];
  "peer.spaces.sync": [PeerSpacesSyncParams, PeerSpacesSyncResult];
  "peer.harness_updates.run": [PeerHarnessUpdatesRunParams, PeerHarnessUpdatesRunResult];
  "peer.preferences.sync": [PeerSpacesSyncParams, PeerSpacesSyncResult];
  "peer.groups.sync": [PeerSpacesSyncParams, PeerSpacesSyncResult];
  "peer.groups.bundle": [{ lineage: string; repo: RepoIdentity; offset: number }, { total: number; sha256: string; data: string; ref_name: string; branch?: string | null }];
  "peer.lists.snapshot": [Empty, NetworkListSnapshot];
  "peer.items.edit": [{ operation_id: string; method: string; params: unknown; expected_updated_at: string }, unknown];
  "peer.spaces.logo": [PeerSpaceLogoParams, PeerSpaceLogoResult];
  "spaces.create": [SpacesCreateParams, Space];
  "spaces.update": [SpacesUpdateParams, Space];
  "spaces.delete": [SpacesDeleteParams, SpacesDeleteResult];
  "spaces.reorder": [SpacesReorderParams, SpacesListResult];
  "threads.list": [ThreadsListParams, ThreadsListResult];
  "threads.search": [ThreadsSearchParams, ThreadsSearchResult];
  "threads.read": [{ thread_id: ThreadId; before_seq?: EventSeq | null; through_seq?: EventSeq | null; limit?: number; message_seq?: EventSeq | null; text_offset?: number | null }, ThreadsReadResult];
  "threads.create": [ThreadsCreateParams, Thread];
  "threads.prewarm": [ThreadsPrewarmParams, ThreadsPrewarmResult];
  "threads.prewarm_cancel": [ThreadsPrewarmCancelParams, ThreadsPrewarmCancelResult];
  "threads.workspace_skip": [ThreadsWorkspaceSkipParams, ThreadsWorkspaceSkipResult];
  "threads.get": [ThreadsGetParams, ThreadsGetResult];
  "threads.recover_omp_answer": [ThreadsRecoverOmpAnswerParams, ThreadsRecoverOmpAnswerResult];
  "threads.tool_output": [ThreadsToolOutputParams, ThreadsToolOutputResult];
  "threads.find": [ThreadsFindParams, ThreadsFindResult];
  "threads.export": [ThreadsExportParams, ThreadsExportResult];
  "threads.update": [ThreadsUpdateParams, Thread];
  "threads.archive": [ThreadsArchiveParams, ThreadsArchiveResult];
  "threads.archive_preview": [ThreadsArchivePreviewParams, ThreadsArchiveResult];
  "threads.unarchive": [ThreadsUnarchiveParams, Thread];
  "threads.send": [ThreadsSendParams, ThreadsSendResult];
  "threads.pal.stop": [ThreadsPalStopParams, ThreadsPalStopResult];
  "threads.pal.retry": [ThreadsPalRetryParams, ThreadsPalRetryResult];
  "threads.release": [ThreadsInterruptParams, Empty];
  "threads.answer": [ThreadsAnswerParams, Empty];
  "threads.compact": [ThreadsInterruptParams, ThreadsSendResult];
  "threads.interrupt": [ThreadsStopParams, Empty];
  /** `/clear`: the next turn starts a fresh provider session; refused while a turn runs. Daemons with `session.clear.v1`. */
  "threads.session.clear": [ThreadsInterruptParams, Empty];
  "threads.account_wait.continue": [ThreadsInterruptParams, ThreadsAccountWaitContinueResult];
  "threads.messages.list": [ThreadMessagesListParams, ThreadMessagesListResult];
  "threads.messages.deliver": [{ message_id: MessageId }, ThreadMessageRecord];
  "threads.messages.dismiss": [{ message_id: MessageId }, ThreadMessageRecord];
  "delegations.worktree_remove": [DelegationsWorktreeRemoveParams, Thread];
  "delegations.remote_list": [DelegationsRemoteListParams, DelegationsRemoteListResult];
  "coordinator.get": [CoordinatorGetParams, Thread | null];
  "coordinator.open": [CoordinatorOpenParams, CoordinatorOpenResult];
  "coordinator.setup": [CoordinatorSetupParams, Thread];
  "coordinator.switch_harness": [CoordinatorSwitchHarnessParams, Thread];
  "coordinator.refresh_context": [CoordinatorRefreshContextParams, CoordinatorRefreshContextResult];
  "coordinator.edit_handoff": [CoordinatorEditHandoffParams, Record<string, never>];
  "tasks.list": [TasksListParams, TasksListResult];
  "tasks.stop": [TaskControlParams, RuntimeTask];
  "tasks.background": [TaskControlParams, RuntimeTask];
  "threads.regenerateTitle": [ThreadsRegenerateTitleParams, Thread];
  "threads.checkpoints": [ThreadsCheckpointsParams, ThreadsCheckpointsResult];
  "threads.diff": [ThreadsDiffParams, Diff];
  "threads.revert": [ThreadsRevertParams, ThreadsRevertResult];
  "threads.fork": [ThreadsForkParams, ThreadsForkResult];
  "threads.regenerate": [ThreadsRegenerateParams, ThreadsRegenerateResult];
  "terminals.create": [TerminalsCreateParams, TerminalInfo];
  "terminals.list": [TerminalsListParams, TerminalsListResult];
  "terminals.input": [TerminalsInputParams, Empty];
  "terminals.resize": [TerminalsResizeParams, Empty];
  "terminals.close": [TerminalsCloseParams, Empty];
  "terminals.subscribe": [TerminalsSubscribeParams, Empty];
  "terminals.unsubscribe": [TerminalsCloseParams, Empty];
  /** Vote this connection visible or hidden. Daemons with `terminal.visibility.v1`. */
  "terminals.visibility": [TerminalsVisibilityParams, TerminalsVisibilityResult];
  "terminals.activity.set": [TerminalsActivitySetParams, Empty];
  "terminals.history.list": [TerminalsHistoryListParams, TerminalsHistoryListResult];
  "terminals.history.clear": [Empty, TerminalsHistoryClearResult];
  "approvals.respond": [ApprovalsRespondParams, Empty];
  "approvals.list": [ApprovalsListParams, ApprovalsListResult];
  "requests.progress": [{ thread_id?: ThreadId | null }, { items: RequestProgress[] }];
  "requests.act": [{ approval_id: ApprovalId; action: string; value?: string | null }, Empty];
  "events.subscribe": [EventsSubscribeParams, EventsSubscribeResult];
  "events.unsubscribe": [EventsUnsubscribeParams, Empty];
  "events.range": [EventsRangeParams, EventsRangeResult];
  "settings.get": [Empty, Settings];
  "settings.update": [SettingsUpdateParams, Settings];
  "computer.status": [Empty, ComputerStatus];
  "computer.setup": [ComputerSetupParams, ComputerStatus];
  /** Remote control. Daemons with `screen.control.v1`. */
  "screen.status": [Empty, ScreenStatus];
  "screen.allow": [ScreenAllowParams, ScreenStatus];
  "screen.answer": [{ session_id: string; answer: ScreenAnswer }, ScreenStatus];
  "screen.grant": [Empty, ScreenStatus];
  "screen.start": [Empty, ScreenSession];
  "screen.frame": [ScreenFrameParams, ScreenFrameResult];
  "screen.input": [{ session_id: string; events: ScreenInput[] }, Empty];
  "screen.clipboard": [{ session_id: string; text?: string }, { text?: string | null }];
  "screen.stop": [{ session_id: string }, Empty];
  "browser.status": [Empty, BrowserStatus];
  "browser.setup": [BrowserSetupParams, BrowserStatus];
  "browser.frame": [BrowserFrameParams, BrowserFrameResult];
  "browser.command": [BrowserCommandParams, BrowserFrameResult];
  "browser.input": [BrowserInputParams, Empty];
  "cursor.status": [Empty, CursorSetupStatus];
  "cursor.setup": [CursorSetupParams, CursorSetupStatus];
  "acp.registry.list": [AcpRegistryListParams, AcpRegistryList];
  "acp.registry.icons": [AcpRegistryIconsParams, AcpRegistryIcons];
  "acp.agents.list": [AcpAgentsListParams, AcpAgentsList];
  "acp.agents.install": [AcpAgentsInstallParams, AcpAgentSummary];
  "acp.agents.add_local": [AcpAgentsAddLocalParams, AcpAgentSummary];
  "acp.agents.update": [AcpAgentsUpdateParams, AcpAgentSummary];
  "acp.agents.set_secret": [AcpAgentsSetSecretParams, AcpAgentSummary];
  "acp.agents.remove": [AcpAgentsRemoveParams, Empty];
  "computer.frame": [ComputerFrameParams, ComputerFrameResult];
  "computer.notes.list": [Empty, ComputerNotesResult];
  "computer.notes.set": [ComputerNoteSetParams, ComputerNotesResult];
  "secrets.target": [SecretsTargetParams, SecretsTargetResult];
  "secrets.store": [SecretsStoreParams, SecretsStoreResult];
  "secrets.add": [SecretsAddParams, SecretsAddResult];
  "usage.summary": [UsageSummaryParams, UsageSummaryResult];
  "usage.limits": [UsageLimitsParams, UsageLimitsResult];
  "usage.quota_sources.get": [Empty, QuotaSourcesResult];
  "usage.quota_sources.set": [QuotaSourcesSetParams, QuotaSourcesResult];
  "usage.reset_credit.redeem": [ResetCreditRedeemParams, ResetCreditRedeemResult];
  "git.status": [GitStatusParams, GitStatus];
  "git.log": [GitLogParams, GitLogResult];
  "git.branches": [GitBranchesParams, GitBranchesResult];
  "git.switch_branch": [GitSwitchBranchParams, GitStatus];
  "git.commit": [GitCommitParams, GitCommitResult];
  "git.commit_draft": [GitCommitDraftParams, GitCommitDraftResult];
  "git.push": [GitPushParams, GitPushResult];
  "git.push_cancel": [GitPushCancelParams, GitPushCancelResult];
  "git.stage": [GitPathsParams, GitStatus];
  "git.unstage": [GitPathsParams, GitStatus];
  "git.discard": [GitPathsParams, GitStatus];
  "git.stash_create": [GitStashCreateParams, GitStatus];
  "git.stash_list": [GitStashListParams, GitStashListResult];
  "git.stash_apply": [GitStashActionParams, GitStatus];
  "git.stash_pop": [GitStashActionParams, GitStatus];
  "git.stash_drop": [GitStashActionParams, GitStatus];
  "github.pr.create": [PrCreateParams, PullRequest];
  "github.pr.create_group": [PrCreateGroupParams, PrCreateGroupResult];
  "github.pr.list": [PrListParams, PrListResult];
  "github.pr.detail": [PrDetailParams, PrDetailResult];
  "github.issue.list": [IssueListParams, IssueListResult];
  "github.issue.detail": [IssueDetailParams, IssueDetailResult];
  "github.issue.comment": [IssueCommentParams, IssueComment];
  "github.pr.page": [PrPageParams, PrPageResult];
  "github.pr.guide.get": [PrGuideGetParams, PrGuideResult];
  "github.pr.guide.set": [PrGuideSetParams, PrGuideResult];
  "github.pr.action": [PrActionParams, Empty];
  "github.actions.runs": [ActionsRunsParams, ActionsRunsResult];
  "github.actions.run": [ActionsRunParams, ActionsRunResult];
  "github.actions.log": [ActionsLogParams, ActionsLogResult];
  "github.actions.artifacts": [ActionsArtifactsParams, ActionsArtifactsResult];
  "github.actions.workflows": [ActionsWorkflowsParams, ActionsWorkflowsResult];
  "github.actions.workflow": [ActionsWorkflowParams, ActionsWorkflowResult];
  "github.actions.action": [ActionsActionParams, ActionsActionResult];
  "github.actions.dispatch": [ActionsDispatchParams, Empty];
  "github.starred": [GithubStarredParams, GithubStarredResult];
  "github.star": [GithubStarParams, Empty];
  "threads.worktree.inspect": [WorktreeInspectParams, WorktreeInspectResult];
  "threads.worktree.remove": [WorktreeRemoveParams, WorktreeInspectResult];
  "threads.worktree.merge_preview": [WorktreeMergePreviewParams, WorktreeMergePreviewResult];
  "threads.worktree.merge": [WorktreeMergeParams, WorktreeMergeResult];
  "network.cached_lists": [{ machine_id: string }, { snapshot: NetworkListSnapshot | null }];
  "network.status": [Empty, NetworkStatus];
  "network.set_enabled": [{ enabled: boolean; only_if_unconfigured?: boolean }, NetworkStatus];
  "network.add": [{ found_id: string }, NetworkAddResult];
  "network.code.create": [Empty, NetworkCodeCreateResult];
  "network.join": [{ code: string; address: string; migrate?: boolean }, MachineCard];
  "network.remove": [NetworkRemoveParams, NetworkStatus];
  "network.pause": [{ machine_id: MachineId; paused: boolean }, MachineCard];
  "network.rename": [{ machine_id: MachineId; name: string }, MachineCard];
  "network.merge": [{ found_id: string }, NetworkStatus];
  "network.rejoin": [Empty, NetworkStatus];
  "network.client_grant": [{ machine_id: MachineId; device_id: string }, NetworkClientGrantResult];
  "network.routes": [{ machine_id: MachineId }, { routes: Route[] }];
  "network.allow.set": [{ machine_id: MachineId; capability: string; allowed: boolean }, MachineCard];
  "network.update_all": [Empty, NetworkUpdateAllResult];
  "network.doctor": [{ machine_id?: MachineId | null }, DoctorReport];
  "machines.info": [Empty, MachineInfo];
  "machines.load": [{ thread_id?: ThreadId; memory_detail?: boolean }, MachineLoad];
  "network.follow_updates.set": [{ enabled: boolean }, NetworkStatus];
  "network.keep_reachable.set": [{ enabled: boolean }, NetworkStatus];
  "network.relay_page.open": [NetworkRelayPageOpenParams, NetworkRelayPageOpenResult];
  "network.relay_page.close": [{ ticket: string }, Empty];
  "peer.ops.sync": [PeerOpsSyncParams, PeerOpsSyncResult];
  "peer.ops.push": [{ ops: OpEnvelope[] }, { accepted: number; rejected: number }];
  "peer.presence": [PeerPresence, Empty];
  "peer.client_token.mint": [{ device_id: string; label: string }, { sealed_token: string; scopes: Scope[] }];
  "peer.device.revoke": [{ device_id: string }, Empty];
  "peer.relay.open": [PeerRelayOpenParams, Empty];
  "peer.relay.data": [PeerRelayDataParams, Empty];
  "peer.relay.close": [PeerRelayCloseParams, Empty];
  "peer.update.start": [PeerUpdateStartParams, PeerUpdateStartResult];
  "outbox.list": [{ target?: MachineId | null; state?: OutboxState | null }, { items: OutboxItem[] }];
  "outbox.retry": [{ id: Uuid }, OutboxItem];
  "outbox.cancel": [{ id: Uuid }, OutboxItem];
  "outbox.enqueue": [{ target: MachineId; operation: OutboxOp }, OutboxItem];
  "peer.delegate": [PeerDelegateParams, PeerDelegateResult];
  "peer.delegation.get": [{ task_id: Uuid; since_seq?: number | null; wait_ms?: number | null }, PeerDelegationView];
  "peer.delegation.cancel": [{ task_id: Uuid }, PeerDelegationView];
  "peer.git.bundle": [PeerGitBundleParams, { received: number }];
  "peer.git.import": [PeerGitImportParams, { commit: string; imported_ref: string }];
  "peer.thread.create": [ThreadsCreateParams, Thread];
  "peer.thread.send": [ThreadsSendParams, ThreadsSendResult];
  "threads.fork_note": [{ thread_id: ThreadId }, ThreadsForkNoteResult];
  "threads.fork_to_machine": [ThreadsForkToMachineParams, ThreadsForkToMachineResult];
  "peer.fork": [PeerForkParams, PeerForkResult];
  "threads.move_to_machine": [ThreadsMoveToMachineParams, ThreadsMoveToMachineResult];
  "threads.move_abandon": [ThreadsMoveAbandonParams, ThreadsMoveAbandonResult];
  "projects.provision_plan": [ProjectsProvisionPlanParams, ProvisionPlan];
  "projects.provision": [ProjectsProvisionParams, ProvisionStatus];
  "projects.provision.status": [{ operation_id: Uuid }, ProvisionStatus];
  "peer.provision.probe": [PeerProvisionProbeParams, PeerProvisionProbe];
  "peer.provision.prepare": [PeerProvisionPrepareParams, PeerProvisionPrepareResult];
  "peer.provision.chunk": [PeerGitBundleParams, { received: number }];
  "peer.provision.import": [PeerProvisionImportParams, PeerProvisionPrepareResult];
  "peer.provision.finish": [PeerProvisionFinishParams, ProvisionResult];
  "peer.tool.call": [PeerToolCallParams, PeerToolCallResult];
  "peer.thread.archive_inbound": [PeerThreadArchiveInboundParams, Empty];
  "settings.network_view": [Empty, SettingsNetworkView];
  "settings.share": [SettingsShareParams, SettingsShareResult];
  "peer.settings.get": [Empty, PeerSettingsGetResult];
  "peer.settings.patch": [SettingsPatch, PeerSettingsPatchResult];
  "peer.federated.read": [PeerFederatedReadParams, PeerFederatedReadResult];
  "peer.login.borrow": [PeerLoginBorrowParams, PeerLoginBorrowResult];
  "peer.login.push": [PeerLoginPushParams, Empty];
  "peer.login.release": [{ loan_id: string }, Empty];
  "peer.login.status": [Empty, PeerLoginStatus];
  "peer.login.release_all": [{ sign_out?: boolean; providers?: ProviderKind[] }, { released: number; signed_out: ProviderKind[] }];
  "peer.login.usage": [{ provider: ProviderKind; account?: string }, UsageLimitsResult];
  "peer.secrets.put": [{ name: string; sealed: string }, Empty];
  "login.broker.status": [Empty, LoginBrokerStatus];
  "login.broker.bind": [LoginBrokerBindParams, LoginBrokerStatus];
  "login.broker.set": [LoginBrokerSetParams, LoginBrokerSetResult];
  "login.broker.revoke": [LoginBrokerRevokeParams, LoginBrokerRevokeResult];
  "secrets.push": [SecretsPushParams, SecretsPushResult];
  "files.send": [FilesSendParams, FilesSendResult];
  "peer.files.begin": [PeerFilesBeginParams, PeerFilesBeginResult];
  "peer.files.chunk": [PeerFilesChunkParams, { offset: number }];
  "peer.files.finish": [{ transfer_id: Uuid }, PeerFilesFinishResult];
  "peer.files.abort": [{ transfer_id: Uuid }, Empty];
  "peer.assets.begin": [PeerAssetsBeginParams, PeerAssetsBeginResult];
  "peer.assets.chunk": [PeerAssetsChunkParams, { offset: number }];
  "peer.assets.finish": [{ asset_id: AssetId }, PeerAssetsFinishResult];
  "plugins.inventory": [Empty, PluginInventory];
  "plugins.network_view": [Empty, PluginsNetworkView];
  "plugins.copy": [PluginsCopyParams, PluginsCopyResult];
  "peer.plugins.inventory": [Empty, PluginInventory];
  "peer.plugins.copy": [PluginsCopyParams, PluginsCopyResult];
  "peer.plugins.install": [PluginInstallRequest, PluginInstallResult];
  "skills.inventory": [Empty, SkillInventory];
  "skills.network_view": [Empty, SkillsNetworkView];
  "skills.copy": [SkillsCopyParams, SkillsCopyResult];
  "peer.skills.inventory": [Empty, SkillInventory];
  "peer.skills.copy": [SkillsCopyParams, SkillsCopyResult];
  "pals.list": [Record<string, never>, PalsListResult];
  "pals.get": [PalIdParams, Pal];
  "pals.create": [PalsCreateParams, Pal];
  "pals.update": [PalsUpdateParams, Pal];
  "pals.set_flags": [PalsSetFlagsParams, Pal];
  "pals.lifecycle": [PalsLifecycleParams, Pal];
  "pals.duplicate": [PalIdParams, Pal];
  "pals.delete": [PalsDeleteParams, Record<string, never>];
  "pals.open": [PalIdParams, PalsOpenResult];
  "pals.versions": [PalIdParams, PalVersionsResult];
  "pals.avatar.get": [PalIdParams, PalAvatarImage];
  "pals.avatar.set": [PalsAvatarSetParams, Pal];
  "memory.scopes": [Record<string, never>, MemoryScopesResult];
  "memory.list": [MemoryListParams, MemoryListResult];
  "memory.read": [MemoryReadParams, MemoryEntry];
  "memory.search": [MemorySearchParams, MemorySearchResult];
  "memory.update": [MemoryUpdateParams, MemoryEntry];
  "memory.delete": [MemoryDeleteParams, Record<string, never>];
  "memory.clear": [MemoryClearParams, Record<string, never>];
  "pals.groups.list": [Record<string, never>, PalGroupsListResult];
  "pals.groups.create": [PalGroupsCreateParams, PalGroup];
  "pals.groups.update": [PalGroupsUpdateParams, PalGroup];
  "pals.groups.delete": [PalGroupIdParams, Record<string, never>];
  "pals.groups.messages": [PalGroupsMessagesParams, PalGroupsMessagesResult];
  "pals.groups.send": [PalGroupsSendParams, PalGroupMessage];
  "pals.groups.continue": [PalGroupIdParams, PalGroup];
  "pals.groups.stop": [PalGroupIdParams, PalGroup];
  "pals.drafts.create": [PalsDraftsCreateParams, PalDraft];
  "pals.heartbeat": [HeartbeatAction & { pal_id: PalId; revision: number }, Pal];
  "pals.learning.get": [PalIdParams, PalLearningState];
  "pals.learning.set": [PalsLearningSetParams, PalLearningState];
  "pals.learning.run": [PalIdParams, PalLearningState];
  "pals.packages.export": [PalsPackagesExportParams, PalsPackagesExportResult];
  "pals.packages.inspect": [PalsPackagesInspectParams, PalPackageSummary];
  "pals.packages.install": [PalsPackagesInstallParams, PalsPackagesInstallResult];
  "pals.packages.update": [PalsPackagesUpdateParams, PalsPackagesUpdateResult];
  "pals.move": [PalsMoveParams, PalsMoveResult];
  "pals.channels.list": [PalChannelsListParams, PalChannelsListResult];
  "pals.channels.create": [PalChannelsCreateParams, PalChannel];
  "pals.channels.update": [PalChannelsUpdateParams, PalChannel];
  "pals.channels.delete": [PalChannelIdParams, Record<string, never>];
  "pals.channels.test": [PalChannelIdParams, PalChannelTestResult];
  "pals.channels.set_secrets": [PalChannelsSetSecretsParams, PalChannel];
  "pals.groups.plan.act": [PalGroupsPlanActParams, PalGroup];
  "pals.groups.plan.edit": [PalGroupsPlanEditParams, PalGroup];
  "ports.forward": [PortsForwardParams, PortForward];
  "ports.list": [Empty, PortsListResult];
  "ports.stop": [{ id: Uuid }, PortsListResult];
  "ports.keep": [PortsKeepParams, PortsKeepResult];
  "cleanup.thread": [{ thread_id: ThreadId }, ThreadCleanup];
  "cleanup.thread.stop": [{ thread_id: ThreadId; pids?: number[] }, CleanupThreadStopResult];
  "cleanup.worktrees": [{ project_id: ProjectId }, { worktrees: CleanupWorktree[] }];
  "cleanup.worktree.usage": [{ path: string; refresh?: boolean }, CleanupWorktreeUsage];
  "cleanup.worktree.clean": [{ path: string }, CleanupWorktreeCleanResult];
  "clipboard.set": [ClipboardSetParams, ClipboardSetResult];
  "clipboard.get": [ClipboardGetParams, ClipboardGetResult];
  "clipboard.status": [Empty, ClipboardStatus];
  "peer.clipboard.set": [{ text: string }, ClipboardSetResult];
  "peer.clipboard.get": [Empty, ClipboardGetResult];
  "peer.clipboard.auto": [{ sealed: string }, Empty];
  "peer.ports.prepare": [PeerPortsPrepareParams, PeerPortsPrepareResult];
  "peer.ports.release": [PeerPortsReleaseParams, Empty];
  "peer.ports.open": [PeerPortsOpenParams, Empty];
  "peer.ports.via": [PeerPortsViaParams, PeerPortsViaResult];
  "peer.ports.hop": [PeerPortsHopParams, PeerPortsHopResult];
  "peer.ports.hop_check": [PeerPortsHopCheckParams, Empty];
  "peer.ports.data": [PeerRelayDataParams, Empty];
  "peer.ports.close": [PeerRelayCloseParams, Empty];
}

// ---- the login broker and pushed keys (ADE-86 S4; design §9.3 and §9.4) ----

/** Where one harness' sign-in comes from on this machine. */
export type BrokerLoginState = "lending" | "borrowing" | "broker_offline" | "broker_not_signed_in" | "broker_unsupported" | "not_used";
export interface AccountBroker {
  machine_id: MachineId;
  /** "VPS": the name clients put in "Signs in through VPS". */
  machine_name: string;
  broker_account: string;
  state: BrokerLoginState;
  message?: string;
}
export interface LendableAccount {
  provider: ProviderKind;
  account: string;
  name: string;
  email?: string;
  plan?: string;
}
export interface BrokerProviderStatus {
  provider: ProviderKind;
  state: BrokerLoginState;
  /** The local account that signs in through the broker. */
  local_account?: string;
  broker_account?: string;
  lendable: LendableAccount[];
  /** The sentence to show ("Claude signs in through the VPS, which is offline · Sign in here instead"). */
  message?: string;
  sessions: number;
}
export interface BrokerLoanView {
  loan_id: string;
  machine_id: MachineId;
  provider: ProviderKind;
  account: string;
  created_at: DateTime;
  expires_at?: DateTime;
  generation?: number;
  last_pushed_at?: DateTime;
  last_error?: string;
}
export interface LoginBrokerRevokeParams {
  loan_id?: string;
  machine_id?: MachineId;
  provider?: ProviderKind;
  all?: boolean;
}
export interface LoginBrokerRevokeResult {
  released: number;
}
export interface LoginBrokerStatus {
  broker?: BrokerInfo;
  is_broker: boolean;
  providers: BrokerProviderStatus[];
  loans: BrokerLoanView[];
  borrowed_loans?: BrokerLoanView[];
  /** The current lender and whether a new setup may borrow from it. Absent with no lender, and from daemons before
   * 0.27.2 (`LOGIN_BROKER_CHOICE_FEATURE`): treat the lender in `broker` as usable then, as those daemons do. */
  lender?: LenderStatus;
  /** Every member, and whether "Share this machine's sign-ins" can pick it. Absent before 0.27.2. */
  lenders?: LenderCandidate[];
  /** The effective lender per lendable agent (`codex`, `omp`; never `claude-code`): the agent's own lender when one is set
   * with `login.broker.set { provider }`, else the default in `lender`. Absent before 0.27.3
   * (`LOGIN_BROKER_PER_KIND_FEATURE`): use `lender` for every agent then. */
  lenders_by_kind?: Partial<Record<ProviderKind, LenderStatus>>;
}
/** `login.broker.status` / `accounts.offers` carry `lender` and `lenders`, `login.broker.set` takes `via`, and a failed
 * borrow carries a `login_borrow` problem with a `sign_in_here` action. */
export const LOGIN_BROKER_CHOICE_FEATURE = "login.broker.choice.v1";
/** A lender per agent (0.27.3): `login.broker.set` takes `provider`, `login.broker.status` and `accounts.offers` carry
 * `lenders_by_kind`. */
export const LOGIN_BROKER_PER_KIND_FEATURE = "login.broker.per_kind.v1";
/** How the lender was chosen: by hand, or by accepting the `always_on` offer. */
export type LenderVia = "manual" | "always_on";
/**
 * The machine that shares its sign-ins, as a new setup sees it. A lender chosen with `login.broker.set` on 0.27.2+ is
 * always usable. A legacy one (`chosen` absent) only while it is always on; otherwise `usable_for_new` is false,
 * `login.broker.bind` refuses new accounts, and `reason` is the sentence to show. Accounts already bound keep working.
 */
export interface LenderStatus {
  machine_id: MachineId;
  name: string;
  chosen?: LenderVia;
  /** Online at least 90% of the last week; absent until there is a day of samples. */
  always_on?: boolean;
  usable_for_new: boolean;
  reason?: string;
}
/** One member, for "Share this machine's sign-ins". */
export interface LenderCandidate {
  machine_id: MachineId;
  name: string;
  is_self: boolean;
  online: boolean;
  /** Runs a Koko that can lend (`login.broker.v1`); false while offline (unknown). */
  supported: boolean;
  always_on?: boolean;
  is_lender: boolean;
  /** It can be picked now; `login.broker.set` still refuses one with nothing signed in to lend. */
  can_share: boolean;
  /** Why it can't ("fedora is offline. Bring it online first."). */
  reason?: string;
}
export interface LoginBrokerBindParams {
  provider: ProviderKind;
  instance: string;
  /** The broker's account to lend; absent unbinds. */
  broker_account?: string | null;
}
export interface LoginBrokerSetParams {
  /** The new broker; absent clears it. */
  machine_id?: MachineId | null;
  /** After the members re-borrowed, ask the old lender to sign out of what it lent. Default false (0.27.2; before, true). */
  sign_out_old?: boolean;
  /** How the lender was chosen; absent means "manual". Setting the current lender again records the choice. */
  via?: LenderVia;
  /** Set the lender of this agent only (0.27.3+, `LOGIN_BROKER_PER_KIND_FEATURE`): `codex` or `omp`.
   * With `machine_id: null` the agent's own lender is removed and it follows the default again. Absent: the default. */
  provider?: ProviderKind;
}
export interface LoginBrokerSetResult {
  status: LoginBrokerStatus;
  rebound: MachineId[];
  offline: MachineId[];
  old_signed_out: ProviderKind[];
  note?: string;
}
export interface PeerLoginBorrowParams {
  provider: ProviderKind;
  account?: string;
  loan_id?: string | null;
}
export interface PeerLoginBorrowResult {
  loan_id: string;
  sealed: string;
  expires_at?: DateTime;
  email?: string;
  plan?: string;
}
export interface PeerLoginPushParams {
  loan_id: string;
  provider: ProviderKind;
  sealed: string;
  expires_at?: DateTime;
}
export interface PeerLoginStatus {
  broker?: MachineId;
  is_broker: boolean;
  lendable: LendableAccount[];
  borrowed_from: MachineId[];
  /** Borrowed loans with a turn running on them now (the lender defers a refresh ahead of expiry). */
  busy_loans?: string[];
  /** The effective lender per lendable agent (0.27.3+). */
  lenders_by_kind?: Partial<Record<ProviderKind, MachineId>>;
  /** The machines this one borrows each agent from (0.27.3+). */
  borrowed_from_by_kind?: Partial<Record<ProviderKind, MachineId[]>>;
  /** Lendable harnesses enabled with `allow_lending` when caller has `machine:logins`. */
  lendable_kinds?: ProviderKind[];
}
export interface SecretsPushParams {
  name: string;
  /** Members to push to; empty or absent means every other member. */
  machines?: MachineId[];
}
export type SecretsPushState = "delivered" | "queued" | "refused";
export interface SecretsPushMachine {
  machine_id: MachineId;
  name: string;
  state: SecretsPushState;
  detail?: string;
}
export interface SecretsPushResult {
  machines: SecretsPushMachine[];
}

export type MethodName = keyof Methods;
export type ParamsOf<M extends MethodName> = Methods[M][0];
export type ResultOf<M extends MethodName> = Methods[M][1];

export interface DaemonUpdate {
  update_id?: string | null;
  target_version?: string | null;
  download_percent?: number | null;
  busy_thread?: string | null;
  status: "not_checked" | "checking" | "current" | "available" | "waiting" | "updating" | "restarting" | "unsupported" | "failed";
  message: string;
  current_version: string;
  latest_version: string | null;
  checked_at: DateTime | null;
}
/**
 * The desktop app updates the machine it runs on for the daemon (ADE-125): each window attaches over its local
 * connection, the daemon sends `app_update.requested` to one of them once nothing is running, and the window reports
 * how far it got. Only the local desktop client may attach.
 */
export interface AppUpdaterAttachParams {
  version: string;
  /** Whether this copy can install a release by itself. */
  can_install: boolean;
  /** Why it cannot, for the machines page. */
  reason?: string;
}
export type AppUpdatePhase = "installing" | "waiting" | "restarting" | "current" | "failed";
export interface AppUpdaterReportParams { download_percent?: number; phase: AppUpdatePhase; version?: string; message?: string }
export interface AppUpdateRequestedNotification {
  /** The version this machine was asked to reach; the app still installs only what its own track's feed offers. */
  version?: string;
  /** Nobody asked: the machine follows another one. The app then also waits for terminals to close. */
  automatic?: boolean;
}
export const APP_UPDATE_REQUESTED_NOTIFICATION = "app_update.requested";

export interface HarnessUpdate {
  kind: ProviderKind;
  status: "not_checked" | "waiting" | "updating" | "updated" | "current" | "unsupported" | "failed";
  message: string;
  /** The installed version: the CLI's own `--version` line from the last update or version check. */
  version: string | null;
  /** When the updater last ran. */
  checked_at: DateTime | null;
  /** The newest version published for this installation's channel. Absent before the first check, when checks are off, when the install has no feed, and from older daemons. */
  latest_version?: string;
  /** `latest_version` is newer than the installed version. */
  update_available?: boolean;
  /** How the harness on this machine was installed. */
  install?: HarnessInstall;
  /** When the version check last asked the feed. */
  latest_checked_at?: DateTime;
  /** When the updater that is running now started. Absent unless `status` is `updating`, and from older daemons. */
  started_at?: DateTime;
  /** How far the running step is, for an updater that prints a percentage. */
  progress_percent?: number;
}

/** `harness_updates.check`: `unreachable` names the harnesses whose release feed did not answer. */
export interface HarnessUpdatesCheckResult {
  updates: HarnessUpdate[];
  unreachable?: ProviderKind[];
}

/** How a harness was installed on a machine. */
export type HarnessInstall = "native" | "standalone" | "script" | "npm" | "homebrew" | "scoop" | "version_manager" | "other";

/** `harness_updates.changed`: the whole list, after any record changed. */
export const HARNESS_UPDATES_CHANGED_NOTIFICATION = "harness_updates.changed";

/** A feature a one-shot helper model generates text for. */
export type HelperTextFeature = "thread_titles" | "thread_recaps" | "commit_messages" | "pull_request_text" | "thread_asides" | "pal_drafts" | "pal_group_plans";

/** Why a helper candidate failed, which decides how fast the failure surfaces. */
export type HelperFailureKind = "configuration" | "deterministic" | "runtime";

/** One helper candidate whose failures have surfaced; a single transient failure never appears. */
export interface HelperCandidateHealth {
  kind: ProviderKind;
  failure: HelperFailureKind;
  /** The most recent reason, in the provider's own words where it gave any. */
  reason: string;
  consecutive_failures: number;
  /** Failures among the candidate's last ten real requests. */
  failures_in_window: number;
  /** Skipped for this long; the next real request after that is its retry. Absent when not paused. */
  paused_for_ms?: number;
  /** Features this candidate was generating for when it failed. */
  features: HelperTextFeature[];
  /** The candidate that generated the text instead, when a fallback succeeded. */
  substitute?: ProviderKind;
}

/** `helper_models.health`: from real requests only, held in memory; reading it never probes a provider. */
export interface HelperHealthResult {
  candidates: HelperCandidateHealth[];
}

/** `helper_models.health_changed`: the whole list, whenever a failure surfaces, clears, or pauses. */
export const HELPER_HEALTH_CHANGED_NOTIFICATION = "helper_models.health_changed";

/** `harness_updates.run_all`. Empty `kinds`: on each machine, the harnesses its own version check found a newer version for. */
export interface HarnessUpdatesRunAllParams {
  kinds?: ProviderKind[];
}

export interface HarnessUpdatesRunAllResult {
  started: { machine_id: MachineId; kinds: ProviderKind[] }[];
  skipped: { machine_id: MachineId; reason: string }[];
}

/** `peer.harness_updates.run`: a member asks this machine to update harnesses. */
export interface PeerHarnessUpdatesRunParams {
  kinds?: ProviderKind[];
}

export interface PeerHarnessUpdatesRunResult {
  started: ProviderKind[];
  reason?: string;
}

export interface ProviderCommand { name: string; description: string; aliases?: string[]; source?: string; input_hint?: string; subcommands?: ProviderCommand[] }

export interface ProviderUsage {
  context?: { used_tokens: number; window_tokens: number };
  /** `resets_text`: the harness's own words for a reset it could not read as a time, such as "Dec 19, 3:10am (Asia/Jakarta)". Absent whenever `resets_at` is known. */
  limits?: { name: string; used_percent: number; window_minutes: number | null; resets_at: number | null; resets_text?: string | null }[];
  /** The prompt cache the latest turn's last request left. Absent when the harness reports nothing to estimate from. */
  prompt_cache?: PromptCache;
}

/** How long the provider keeps a turn's prompt cache, and when it lapses. */
export interface PromptCache {
  /** Seconds an entry lives after a request. Absent: unknown. */
  ttl_seconds?: number | null;
  /** When the cache of the turn's last request expires. Absent: unknown. */
  expires_at?: DateTime | null;
  /** The provider's documented default rather than a value read from the response. */
  estimated?: boolean;
}

export type IntegrationKind = "plugin" | "connector";
export type IntegrationAction = "install" | "uninstall" | "enable" | "disable" | "update";
export interface Integration {
  id: string; name: string; kind: IntegrationKind; description: string | null;
  scope: string | null; installed: boolean; enabled: boolean; status: string;
  actions: IntegrationAction[]; connect_url: string | null; can_login: boolean;
}
export interface IntegrationsCatalog { items: Integration[]; warnings: string[] }
export interface IntegrationChangeResult { message: string; connections: Integration[] }

export interface ArtifactTool { seq: number; at: DateTime; call: ToolCall; output: JsonValue | null; is_error: boolean }

export interface SubagentMessage {
  id: MessageId;
  thread_id: ThreadId;
  root_thread_id: ThreadId;
  task_id: string;
  native_task_id: string;
  session_instance_id: string;
  turn_id: TurnId;
  message: UserMessage;
  status: "pending" | "delivered" | "failed";
  error: string | null;
  parent_message_id: MessageId | null;
  parent_queued: boolean;
  created_at: string;
  updated_at: string;
}
export interface SubagentMessageActionParams { thread_id: ThreadId; message_id: MessageId; }


/** The repository identity of a project whose Space is replicated. */
export interface SpaceProject {
  machine_id: MachineId;
  project_id: ProjectId;
  previous_machine_ids?: MachineId[];
  kind?: ProjectKind;
  repo?: RepoIdentity | null;
  repos?: RepoIdentity[];
}
export interface SpacePlacement {
  project: SpaceProject;
  space_id: SpaceId;
  lamport: number;
  signer: string;
  op_id: string;
}
export interface SpacesPlaceParams { project: SpaceProject; space_id: SpaceId }
export interface SpaceField {
  network_id: string;
  lamport: number;
  entity: string;
  field: string;
  value: unknown;
  at: string;
}
export interface PeerSpacesSyncParams { digest: string; ids?: string[]; fields?: OpEnvelope[] }
export interface PeerSpacesSyncResult { digest: string; ids: string[]; fields: OpEnvelope[] }
export interface PeerSpaceLogoParams { hash: string }
export interface PeerSpaceLogoResult { data: string }

export interface NetworkListSnapshot { machine_id: string; fetched_at: string; stale: boolean; projects: Project[]; threads: Thread[]; }

/** `data.hook_no_verdict` of a Claude Code `provider_notice` (level `warning`): a PreToolUse hook gave no verdict on call `tool_use_id`, so it did not check
 * it. Claude Code's own fields, plus (from Koko 0.25.1, additive) the hook's `hook_name`, `command` and Claude Code's own `error` text when the hook's
 * failure was seen. `plugin_id` is `name@marketplace` for a plugin's hook; a hook in settings.json has none. `hookWarnings.ts` words it. */
export interface HookNoVerdictData {
  hook_no_verdict: {
    hook_event: string
    tool_use_id: string
    timed_out: boolean
    plugin_id?: string
    plugin_root?: string
    hook_name?: string
    command?: string
    error?: string
  }
}

/** How a thread's latest turn ended (#178). Every field is a recorded fact of that turn. */
export interface TurnRecap {
  turn_id: string;
  outcome: TurnRecapOutcome;
  /** Files the turn changed; absent when unknown (no checkpoint), never a guessed zero. */
  files_changed?: number;
  /** How long the turn ran; absent for a failure that reported none. */
  duration_ms?: number;
  at: string;
}

export type TurnRecapOutcome = "completed" | "waiting" | "failed" | "stopped";
