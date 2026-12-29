//! Event-sourced thread log. Every state change to a thread is an event; the
//! daemon persists them in order and clients subscribe to the stream.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::*;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadEvent {
    pub seq: EventSeq,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    pub at: DateTime<Utc>,
    #[serde(flatten)]
    pub payload: EventPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventPayload {
    ThreadCreated {
        thread: Thread,
    },
    /// Title, model, permission mode, pin, status or session changed.
    ThreadUpdated {
        thread: Thread,
    },
    ThreadArchived,
    /// Worktree metadata stays on the thread; this ref retains the recoverable source.
    WorktreeCleaned {
        branch: String,
        recovery_commit: String,
    },
    WorktreeRestored {
        branch: String,
    },
    /// A saved native conversation was adopted without replaying its tools.
    SessionImported {
        provider: ProviderKind,
        session_id: String,
    },
    MessageQueued {
        message: crate::methods::QueuedMessage,
    },
    MessageRemoved {
        message_id: MessageId,
    },
    MessageQueueUpdated {
        message: crate::methods::QueuedMessage,
    },
    /// A queued follow-up moved one position, past the neighbor it crossed.
    /// The two rows swap queue positions; neither message changes.
    MessageQueueMoved {
        message_id: MessageId,
        anchor_id: MessageId,
    },
    /// A queued follow-up merged into the one directly before it: `message`
    /// is the merged follow-up at the first row's position, and `merged_id`
    /// is the later row it absorbed, which leaves the queue.
    MessageQueueMerged {
        message: crate::methods::QueuedMessage,
        merged_id: MessageId,
    },
    /// A message was pinned or unpinned. Emitted with no turn id: a pin is
    /// the user's organization of the thread, never part of a turn, so a
    /// rewind never truncates it. `pin` carries the full record when pinning.
    MessagePinUpdated {
        message_id: MessageId,
        pinned: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pin: Option<crate::methods::MessagePin>,
    },
    SubagentMessageUpdated {
        message: SubagentMessage,
    },
    MessageSteered {
        message_id: MessageId,
        message: UserMessage,
    },
    ThreadNotesUpdated {
        notes: crate::methods::ThreadNotes,
    },
    /// The thread's persistent goal was set, edited, paused, resumed or
    /// cleared (#114); `goal` is the whole current record, `None` after a
    /// clear. Emitted with no turn id: the goal is the person's objective
    /// for the thread, never a transcript message, so clients fold it into
    /// thread state and render no row for it.
    ThreadGoalUpdated {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        goal: Option<crate::methods::ThreadGoal>,
    },
    /// A message another thread sent this one is waiting for the user to
    /// deliver or dismiss. Emitted on the recipient thread.
    ThreadMessageHeld {
        message: ThreadMessageRecord,
    },
    /// A held message was delivered or dismissed. Emitted on the recipient thread.
    ThreadMessageResolved {
        message_id: MessageId,
        resolution: HeldResolution,
    },
    /// A thread message changed state after it was created (queued, steered,
    /// delivered, answered, dismissed or failed). Emitted on the sender's
    /// thread (when it has one) and on the recipient's.
    ThreadMessageUpdated {
        message: ThreadMessageRecord,
    },
    TurnStarted {
        message_id: MessageId,
        message: UserMessage,
        /// The interaction mode this turn ran in (#111); absent means
        /// `default`, including turns recorded before modes existed.
        #[serde(default, skip_serializing_if = "InteractionMode::is_default")]
        interaction_mode: InteractionMode,
    },
    /// The daemon changed the thread's interaction mode itself, for a
    /// reason only it can issue (see [`InteractionModeChangeReason`]).
    /// Clients move a Plan composer to `mode` only for this event; an
    /// ordinary mode toggle arrives as `thread_updated` instead.
    InteractionModeChanged {
        mode: InteractionMode,
        reason: InteractionModeChangeReason,
    },
    /// Native provider output resumed a settled turn without a new user message.
    /// Its next completion replaces the summary with cumulative accounting.
    TurnResumed,
    /// Provider assigned or confirmed its own session id.
    ProviderSessionBound {
        session_id: String,
        model: Option<String>,
    },
    /// The daemon closed the agent process while the thread was idle. The
    /// next message resumes the provider session; nothing is lost.
    ProviderSessionReleased {
        reason: SessionReleaseReason,
    },
    AssistantTextDelta {
        message_id: MessageId,
        #[serde(default)]
        origin: EventOrigin,
        delta: String,
    },
    ImageReceived {
        id: String,
        origin: EventOrigin,
        /// A URL, a path or an inline `data:` URL. Empty when `media` holds the image.
        source: String,
        /// The image, stored outside the event log (events since 0.24.0).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media: Option<MediaRef>,
    },
    AssistantThinkingDelta {
        message_id: MessageId,
        #[serde(default)]
        origin: EventOrigin,
        delta: String,
    },
    /// The provider closed the reasoning it was streaming into this message.
    /// The message itself may continue with text or tool calls.
    AssistantThinkingCompleted {
        message_id: MessageId,
        #[serde(default)]
        origin: EventOrigin,
    },
    AssistantMessageCompleted {
        message_id: MessageId,
        #[serde(default)]
        origin: EventOrigin,
        text: String,
        thinking: Option<String>,
    },
    /// Explicit native OMP boundaries recovered without rewriting old events.
    AssistantMessageBlocksRecovered {
        message_id: MessageId,
        session_id: String,
        native_entry_id: String,
        blocks: Vec<RecoveredAssistantBlock>,
        terminal_message_id: MessageId,
    },
    HtmlPublished {
        visual: HtmlVisual,
    },
    /// A visual that asked the reader a question got its answer, or stopped
    /// waiting. `message` is the reader's typed reply (`Replied`), shown as
    /// their message.
    VisualAnswered {
        visual_id: uuid::Uuid,
        status: VisualAnswerStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answer: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<MessageId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<UserMessage>,
    },
    /// A command in the session asked to open a web page. It waits for the user (see
    /// [`BrowserOpenRequest`]).
    BrowserOpenRequested {
        request: BrowserOpenRequest,
    },
    /// A page row was opened on a client or dismissed.
    BrowserOpenResolved {
        request_id: uuid::Uuid,
        resolution: BrowserOpenResolution,
    },
    /// An MCP tool call opened an MCP App; its document was snapshotted with the thread.
    McpAppAttached {
        tool_call_id: String,
        app: McpApp,
    },
    ToolCallStarted {
        call: ToolCall,
        #[serde(default)]
        origin: EventOrigin,
    },
    ToolCallOutputDelta {
        tool_call_id: String,
        delta: String,
    },
    ToolCallCompleted {
        tool_call_id: String,
        output: Value,
        /// Transport-only marker used by opt-in compact event subscriptions.
        /// Persisted events always leave this false; clients fetch the exact
        /// result through `threads.tool_output` when it is true.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        output_omitted: bool,
        /// Transport-only capability marker for exact output-delta recovery.
        /// Durable events leave this false; compact subscriptions set it when
        /// the matching sequence-bounded RPC is available.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream_recoverable: bool,
        is_error: bool,
        /// No result was ever recorded for this call: the agent exited, the
        /// daemon stopped or restarted, or the turn ended before the tool
        /// returned, so whether it ran is unknown. `output` says which.
        /// A real result recorded later replaces this mark. Absent on
        /// ordinary results and on events from before it existed.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        result_unknown: bool,
    },
    /// A provider-owned subagent, process, or monitor became visible.
    RuntimeTaskStarted {
        task: RuntimeTask,
    },
    /// Full latest-state snapshot for an existing provider-owned task.
    RuntimeTaskUpdated {
        task: RuntimeTask,
    },
    /// Terminal snapshot retained in the event log for history and recovery.
    RuntimeTaskCompleted {
        task: RuntimeTask,
    },
    AsyncQuestionsRequested {
        request: AsyncQuestionRequest,
    },
    AsyncQuestionsAnswered {
        request_id: String,
        answers: Vec<String>,
        message_id: MessageId,
        message: UserMessage,
    },
    UserInputRequested {
        approval: ApprovalRequest,
    },
    ApprovalRequested {
        approval: ApprovalRequest,
    },
    ApprovalResolved {
        approval_id: ApprovalId,
        decision: ApprovalDecision,
        /// The delegating agent that answered for the user (`koko_answer_question`); absent when the user did.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answered_by: Option<crate::RequestAnswerer>,
    },
    /// A harness permission request that Koko allowed without asking,
    /// because the thread is in Full access. Never raised for questions.
    ApprovalAutoAllowed {
        approval: ApprovalRequest,
    },
    TurnCompleted {
        stop_reason: StopReason,
        usage: Usage,
        cost_usd: Option<f64>,
        duration_ms: u64,
        /// Durable identity of the terminal non-empty root assistant message.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        terminal_message_id: Option<MessageId>,
        /// A scheduled check that succeeded with no reply and settled quietly: clients leave no
        /// done marker and send no completion notification for this turn.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        quiet: bool,
    },
    TurnFailed {
        error: String,
        /// What the failure means for the person: signed out, the agent isn't installed, rate limited, and so
        /// on. Absent on events from before it existed and when Koko can't tell; `error` is then all there is.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        problem: Option<crate::rpc::Problem>,
        /// What the failed attempt reported spending, in the same shape a
        /// completed turn carries. Absent when it reported nothing (and on
        /// events from before it existed): no invented zero. The figures
        /// are partial, and the recorded usage row stays the total of
        /// record when late figures arrive after the turn settled.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
    },
    ProviderCommandsUpdated {
        commands: Vec<crate::ProviderCommand>,
    },
    /// A same-thread native account/harness transition. Context telemetry and
    /// commands from the outgoing session no longer describe the new session.
    SessionTransitioned {
        from: ProviderInstance,
        to: ProviderInstance,
        native_resume: bool,
        text: String,
        /// An ordinary thread's harness switch (#218): the handoff summary the
        /// receiving harness was given, shown to the user on this record.
        /// Absent for account switches and records from before it existed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_summary: Option<String>,
        /// Who wrote `handoff_summary`: the previous harness, or Koko from
        /// the transcript when that harness could not (`transcript`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_source: Option<crate::HandoffSource>,
        /// The facts Koko carried with the summary (files changed, open
        /// tasks, permission mode), as the receiving harness read them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        carried_facts: Option<String>,
    },
    /// `/clear` (`threads.session.clear`): the agent process was closed and the next turn starts a fresh
    /// provider session on the same harness, account, model, effort and mode. The transcript stays; clients
    /// show a "New session" divider. A rewind to a turn before it resumes `previous_session_id` again.
    SessionCleared {
        /// The provider session the thread had before the clear, when it had one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_session_id: Option<String>,
        /// The harness account that session belongs to.
        provider: ProviderInstance,
    },
    /// The thread's model or effort changed since its previous turn, on the same harness account (a harness or
    /// account change shows `SessionTransitioned` instead). Emitted just before the turn that uses the new
    /// selection; clients show one thin line ("Opus 5.5 · High").
    TurnSettingsChanged {
        provider: ProviderInstance,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_effort: Option<String>,
    },
    /// The thread's permission mode or branch changed since its previous turn. Emitted just before the turn that
    /// runs under the new context; each pair is present only when that part changed. Clients show one thin line per
    /// change ("Supervised → Full access", "Now on feat/login").
    TurnContextChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<PermissionMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_permission_mode: Option<PermissionMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_branch: Option<String>,
    },
    /// The person moved the thread to another account of the same harness: its limit
    /// ran out (`limit`, `threads.switch_continue`) or its account is not usable on this
    /// machine (`unavailable`, `threads.target.set`). Koko never switches by itself
    /// (provider terms). Undo is a normal `threads.target.set` back to `from`.
    AccountSwitched {
        from: ProviderInstance,
        to: ProviderInstance,
        reason: AccountSwitchReason,
        /// The line clients show, with the account names.
        #[serde(default)]
        text: String,
    },
    /// The thread's own account is out of limit: the thread continues on it by itself at
    /// `until` (its reset, plus a small margin), unless the person switches account first.
    /// Cancelled with `threads.interrupt` or a new message.
    AccountWait {
        until: DateTime<Utc>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<ProviderInstance>,
        #[serde(default)]
        text: String,
    },
    /// A wait from `AccountWait` ended: cancelled (Stop, or a new message), or
    /// the limit reset and the thread continues now.
    AccountWaitEnded {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<ProviderInstance>,
        cancelled: bool,
        #[serde(default)]
        text: String,
    },
    /// A direct send is held while its agent updates: the message has not started a turn yet.
    /// Clients show that message (by `message_id`) as waiting; this is not a transcript row,
    /// and replaying it after the send settled shows nothing.
    SendWaitingForAgentUpdate {
        message_id: MessageId,
        provider: ProviderKind,
        #[serde(default)]
        text: String,
    },
    /// A `SendWaitingForAgentUpdate` wait ended, on every exit: the update succeeded and the
    /// send proceeds, the update failed or the wait timed out and the send fails retryably
    /// under the same message id, or the send was abandoned while waiting.
    SendAgentUpdateWaitEnded {
        message_id: MessageId,
        provider: ProviderKind,
        outcome: AgentUpdateWaitOutcome,
        #[serde(default)]
        text: String,
    },
    ProviderUsageUpdated {
        usage: ProviderUsage,
    },
    /// Koko started this turn's compaction itself: the thread sat idle above
    /// 200 000 tokens and its prompt cache was about to expire ("Compact idle
    /// threads: Before the cache expires"). Clients show a notice row instead of
    /// the `/compact` message and send no notification for the turn.
    IdleCompactionStarted {
        /// Context size when Koko decided to compact.
        context_tokens: u64,
        /// When the prompt cache would have expired.
        cache_expires_at: DateTime<Utc>,
        /// How long that cache lives after a request, when known.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cache_ttl_seconds: Option<u64>,
    },
    /// Labs, "Compact in the background" (issue #386): this turn continues in a
    /// compacted copy of the thread's provider session that Koko prepared while
    /// earlier turns ran. The source session is kept: a rewind to a turn before the
    /// switch resumes it. Exchanges after the copy was made reached the copy as text,
    /// in front of this turn's message (provider copy only).
    BackgroundCompactionSwitched {
        /// The harness account both sessions belong to.
        provider: ProviderInstance,
        /// The session the thread had before the switch. Rewinds before the switch go back to it.
        previous_session_id: String,
        /// The compacted copy the thread continues in.
        session_id: String,
        /// Context size of the source when it was copied.
        context_tokens_before: u64,
        /// Context size of the copy after its compaction, when the harness reports it
        /// (Codex, OpenCode, Pi and OMP report it only with their next reply).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_tokens_after: Option<u64>,
        /// Exchanges after the copy was made, carried into it as text.
        tail_turns: u32,
        /// What the copy's compaction cost, when the harness reported it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
    },
    /// Labs, "Compact in the background": a prepared (or half-prepared) copy was
    /// thrown away and the thread keeps its own session; the harness compacts it
    /// as it always does. Carries what the copy cost, so the spend stays visible.
    BackgroundCompactionDiscarded {
        reason: BackgroundCompactionDiscard,
        /// Context size of the source when it was copied.
        context_tokens_before: u64,
        /// What the copy's compaction cost, when it got that far and the harness reported it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
    },
    /// Provider emitted an informational notice (compaction, status, warnings).
    ProviderNotice {
        level: NoticeLevel,
        text: String,
        data: Option<Value>,
        /// Set on an error notice whose cause Koko could classify (see `TurnFailed::problem`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        problem: Option<crate::rpc::Problem>,
    },
    /// A git checkpoint was taken or completed for this turn.
    CheckpointUpdated {
        checkpoint: Checkpoint,
    },
    /// The thread was rewound to before `turn_id`. `files_restored` is false
    /// for a conversation-only rewind, which leaves the working tree as it
    /// is; events recorded before the choice existed always restored files.
    WorkspaceReverted {
        to_turn_id: TurnId,
        commit: String,
        #[serde(default = "default_true")]
        files_restored: bool,
        #[serde(default)]
        conversation: RewindConversation,
        /// Every turn the rewind removed (the target and later live turns),
        /// recorded in the same append as the rewind itself so a late delta
        /// or completion for one of them can be recognised after a restart.
        /// Absent on rewinds recorded before the ids were kept.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        removed_turn_ids: Vec<TurnId>,
    },
    /// This thread forked from another thread: the copied history ends at
    /// `source_turn_id`, and this event is the visible boundary. Emitted
    /// once, right after the copied events, with the source turn as its
    /// turn so clients draw the divider after that turn.
    ThreadForked {
        source_thread_id: ThreadId,
        source_turn_id: TurnId,
        /// The source thread's title when the fork was made.
        source_title: String,
        conversation: crate::ForkConversation,
        environment: crate::ForkEnvironment,
    },
    /// After a turn of a group worktree thread: these deselected members' original
    /// checkouts changed (uncommitted files or HEAD) while the turn ran. Never reverted.
    OutsideRepoChanged {
        repos: Vec<OutsideRepoChange>,
    },
    /// After a turn settles: its tool records show file edits outside the
    /// thread's folder, which the turn diff cannot show. Written once per
    /// turn; only paths the turn's own tool records named are counted.
    OutsideEditsDetected {
        edits: OutsideEdits,
    },
    /// After a turn: it created or pushed to this pull request. Written once per
    /// pull request per turn, when the turn ends.
    PullRequestLinked {
        link: PullRequestLink,
    },
    /// A Coordinator's context refresh began: the old session is writing its
    /// handoff. Sends queue and steering is refused until `ContextRotated`.
    ContextRotationStarted {
        rotation_id: String,
        reason: RotationReason,
        used_tokens: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_tokens: Option<u64>,
    },
    /// The provider session was replaced by a fresh one inside the same thread.
    /// The next message carries the handoff and the facts Koko tracks.
    ContextRotated {
        rotation_id: String,
        reason: RotationReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<String>,
        handoff_status: HandoffStatus,
        carried: RotationCarried,
        from: HarnessRef,
        to: HarnessRef,
        /// The refresh failed before the old session was released: that session
        /// carries on, its context was not reset, and no seed waits.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        session_kept: bool,
    },
    /// The user corrected the latest rotation's handoff.
    HandoffEdited {
        rotation_id: String,
        text: String,
    },
    /// A thread moved here with "Continue on…" brought the conversation it had on another machine
    /// (design §7.2): the visible messages and tool call summaries, no large outputs. Clients show it
    /// as a collapsed "Earlier on <machine>" block before the first turn.
    HistoryImported {
        from_machine: crate::MachineId,
        from_machine_name: String,
        from_thread: ThreadId,
        from_title: String,
        items: Vec<crate::HistoryItem>,
        /// Older items left out to fit the size cap.
        #[serde(default, skip_serializing_if = "is_zero")]
        omitted: u32,
    },
    /// User message that tagged one or more Pals in a regular thread.
    PalMentionSent {
        message_id: MessageId,
        message: UserMessage,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pal_mentions: Vec<crate::ThreadPalMention>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_to_consultation_id: Option<uuid::Uuid>,
    },
    /// A Pal consultation lane started answering a mention in a regular thread.
    PalConsultationStarted {
        consultation_id: uuid::Uuid,
        source_message_id: MessageId,
        pal_id: crate::PalId,
        pal_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pal_avatar: Option<crate::PalAvatar>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pal_hue: Option<u16>,
        lane_thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lane_turn_id: Option<TurnId>,
    },
    /// Incremental text or tool activity from a running Pal consultation.
    PalConsultationDelta {
        consultation_id: uuid::Uuid,
        pal_id: crate::PalId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text_delta: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_activity: Option<crate::PalConsultationToolActivity>,
    },
    /// Terminal state of a Pal consultation.
    PalConsultationCompleted {
        consultation_id: uuid::Uuid,
        pal_id: crate::PalId,
        status: crate::PalConsultationStatus,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        tools: Vec<crate::PalConsultationToolActivity>,
    },
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

impl EventPayload {
    /// The persisted/wire discriminant, without allocating or traversing payload data.
    /// Keep this exhaustive: adding an event must also select its Serde wire tag.
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::ThreadCreated { .. } => "thread_created",
            Self::ThreadUpdated { .. } => "thread_updated",
            Self::ThreadArchived => "thread_archived",
            Self::WorktreeCleaned { .. } => "worktree_cleaned",
            Self::WorktreeRestored { .. } => "worktree_restored",
            Self::SessionImported { .. } => "session_imported",
            Self::MessageQueued { .. } => "message_queued",
            Self::MessageRemoved { .. } => "message_removed",
            Self::MessageQueueUpdated { .. } => "message_queue_updated",
            Self::MessageQueueMoved { .. } => "message_queue_moved",
            Self::MessageQueueMerged { .. } => "message_queue_merged",
            Self::MessagePinUpdated { .. } => "message_pin_updated",
            Self::SubagentMessageUpdated { .. } => "subagent_message_updated",
            Self::MessageSteered { .. } => "message_steered",
            Self::ThreadNotesUpdated { .. } => "thread_notes_updated",
            Self::ThreadGoalUpdated { .. } => "thread_goal_updated",
            Self::ThreadMessageHeld { .. } => "thread_message_held",
            Self::ThreadMessageResolved { .. } => "thread_message_resolved",
            Self::ThreadMessageUpdated { .. } => "thread_message_updated",
            Self::TurnStarted { .. } => "turn_started",
            Self::InteractionModeChanged { .. } => "interaction_mode_changed",
            Self::TurnResumed => "turn_resumed",
            Self::ProviderSessionBound { .. } => "provider_session_bound",
            Self::ProviderSessionReleased { .. } => "provider_session_released",
            Self::AssistantTextDelta { .. } => "assistant_text_delta",
            Self::ImageReceived { .. } => "image_received",
            Self::AssistantThinkingDelta { .. } => "assistant_thinking_delta",
            Self::AssistantThinkingCompleted { .. } => "assistant_thinking_completed",
            Self::AssistantMessageCompleted { .. } => "assistant_message_completed",
            Self::AssistantMessageBlocksRecovered { .. } => "assistant_message_blocks_recovered",
            Self::HtmlPublished { .. } => "html_published",
            Self::VisualAnswered { .. } => "visual_answered",
            Self::BrowserOpenRequested { .. } => "browser_open_requested",
            Self::BrowserOpenResolved { .. } => "browser_open_resolved",
            Self::McpAppAttached { .. } => "mcp_app_attached",
            Self::ToolCallStarted { .. } => "tool_call_started",
            Self::ToolCallOutputDelta { .. } => "tool_call_output_delta",
            Self::ToolCallCompleted { .. } => "tool_call_completed",
            Self::RuntimeTaskStarted { .. } => "runtime_task_started",
            Self::RuntimeTaskUpdated { .. } => "runtime_task_updated",
            Self::RuntimeTaskCompleted { .. } => "runtime_task_completed",
            Self::AsyncQuestionsRequested { .. } => "async_questions_requested",
            Self::AsyncQuestionsAnswered { .. } => "async_questions_answered",
            Self::UserInputRequested { .. } => "user_input_requested",
            Self::ApprovalRequested { .. } => "approval_requested",
            Self::ApprovalResolved { .. } => "approval_resolved",
            Self::ApprovalAutoAllowed { .. } => "approval_auto_allowed",
            Self::TurnCompleted { .. } => "turn_completed",
            Self::TurnFailed { .. } => "turn_failed",
            Self::ProviderCommandsUpdated { .. } => "provider_commands_updated",
            Self::SessionTransitioned { .. } => "session_transitioned",
            Self::SessionCleared { .. } => "session_cleared",
            Self::TurnSettingsChanged { .. } => "turn_settings_changed",
            Self::TurnContextChanged { .. } => "turn_context_changed",
            Self::AccountSwitched { .. } => "account_switched",
            Self::AccountWait { .. } => "account_wait",
            Self::AccountWaitEnded { .. } => "account_wait_ended",
            Self::SendWaitingForAgentUpdate { .. } => "send_waiting_for_agent_update",
            Self::SendAgentUpdateWaitEnded { .. } => "send_agent_update_wait_ended",
            Self::ProviderUsageUpdated { .. } => "provider_usage_updated",
            Self::IdleCompactionStarted { .. } => "idle_compaction_started",
            Self::BackgroundCompactionSwitched { .. } => "background_compaction_switched",
            Self::BackgroundCompactionDiscarded { .. } => "background_compaction_discarded",
            Self::ProviderNotice { .. } => "provider_notice",
            Self::CheckpointUpdated { .. } => "checkpoint_updated",
            Self::WorkspaceReverted { .. } => "workspace_reverted",
            Self::ThreadForked { .. } => "thread_forked",
            Self::OutsideRepoChanged { .. } => "outside_repo_changed",
            Self::OutsideEditsDetected { .. } => "outside_edits_detected",
            Self::PullRequestLinked { .. } => "pull_request_linked",
            Self::ContextRotationStarted { .. } => "context_rotation_started",
            Self::ContextRotated { .. } => "context_rotated",
            Self::HandoffEdited { .. } => "handoff_edited",
            Self::HistoryImported { .. } => "history_imported",
            Self::PalMentionSent { .. } => "pal_mention_sent",
            Self::PalConsultationStarted { .. } => "pal_consultation_started",
            Self::PalConsultationDelta { .. } => "pal_consultation_delta",
            Self::PalConsultationCompleted { .. } => "pal_consultation_completed",
        }
    }

    /// Whether `kind` names a variant this build knows. Only consulted when a
    /// stored payload fails to decode, to tell an event a newer daemon wrote
    /// (skip it) from a corrupt payload of a known kind (fail). Keep this list
    /// aligned with `kind` above when adding a variant.
    pub fn is_known_kind(kind: &str) -> bool {
        const KNOWN: &[&str] = &[
            "thread_created",
            "thread_updated",
            "thread_archived",
            "worktree_cleaned",
            "worktree_restored",
            "session_imported",
            "message_queued",
            "message_removed",
            "message_queue_updated",
            "message_queue_moved",
            "message_queue_merged",
            "message_pin_updated",
            "subagent_message_updated",
            "message_steered",
            "thread_notes_updated",
            "thread_goal_updated",
            "thread_message_held",
            "thread_message_resolved",
            "thread_message_updated",
            "turn_started",
            "interaction_mode_changed",
            "turn_resumed",
            "provider_session_bound",
            "provider_session_released",
            "assistant_text_delta",
            "image_received",
            "assistant_thinking_delta",
            "assistant_thinking_completed",
            "assistant_message_completed",
            "assistant_message_blocks_recovered",
            "html_published",
            "visual_answered",
            "browser_open_requested",
            "browser_open_resolved",
            "mcp_app_attached",
            "tool_call_started",
            "tool_call_output_delta",
            "tool_call_completed",
            "runtime_task_started",
            "runtime_task_updated",
            "runtime_task_completed",
            "async_questions_requested",
            "async_questions_answered",
            "user_input_requested",
            "approval_requested",
            "approval_resolved",
            "approval_auto_allowed",
            "turn_completed",
            "turn_failed",
            "provider_commands_updated",
            "session_transitioned",
            "session_cleared",
            "turn_settings_changed",
            "turn_context_changed",
            "account_switched",
            "account_wait",
            "account_wait_ended",
            "send_waiting_for_agent_update",
            "send_agent_update_wait_ended",
            "provider_usage_updated",
            "idle_compaction_started",
            "background_compaction_switched",
            "background_compaction_discarded",
            "provider_notice",
            "checkpoint_updated",
            "workspace_reverted",
            "thread_forked",
            "outside_repo_changed",
            "outside_edits_detected",
            "pull_request_linked",
            "context_rotation_started",
            "context_rotated",
            "handoff_edited",
            "history_imported",
            "pal_mention_sent",
            "pal_consultation_started",
            "pal_consultation_delta",
            "pal_consultation_completed",
        ];
        KNOWN.contains(&kind)
    }
}

/// One retained native text/thinking block, placed immediately before the next
/// native tool invocation, or before the turn summary after the final tool.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RecoveredAssistantBlock {
    pub message_id: MessageId,
    pub content_index: u32,
    pub text: String,
    pub thinking: Option<String>,
    pub before_tool_call_id: Option<String>,
    pub seq: EventSeq,
    pub at: DateTime<Utc>,
}

/// Why a thread moved to another account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountSwitchReason {
    /// The account ran out of its 5-hour or weekly limit.
    Limit,
    /// The account is not signed in on this machine, or the machine it borrows from is unreachable.
    Unavailable,
}

/// How a send's wait for its agent's update ended (`SendAgentUpdateWaitEnded`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentUpdateWaitOutcome {
    /// The update finished; the send proceeds.
    Succeeded,
    /// The update failed; the send does not start a turn and stays retryable.
    Failed,
    /// The update outlasted the send's wait bound; the send stays retryable.
    TimedOut,
    /// The send left the wait without the update deciding it (the thread went
    /// away, the caller disconnected, the daemon stopped).
    Cancelled,
    /// The update did not run after all (the agent was busy, or updates were
    /// turned off while it queued); the send proceeds as it would have.
    Deferred,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum NoticeLevel {
    Info,
    Warning,
    Error,
}

/// Params of the `event` notification.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventNotification {
    pub subscription_id: SubscriptionId,
    pub event: ThreadEvent,
    /// Other subscriptions on this socket that receive this same event. Sent only for
    /// grouped live `tool_call_output_delta` notifications to opted-in subscriptions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_subscription_ids: Vec<SubscriptionId>,
}

/// Sent after all subscription replay events through `head_seq` have been queued.
/// Live events for the connection cannot overtake this notification.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventsReadyNotification {
    pub subscription_id: SubscriptionId,
    pub head_seq: EventSeq,
}

#[cfg(test)]
mod kind_tests {
    use super::*;

    #[test]
    fn kind_matches_serde_for_empty_scalar_and_large_payload_events() {
        let examples = [
            EventPayload::ThreadArchived,
            EventPayload::TurnResumed,
            EventPayload::MessageRemoved { message_id: MessageId::nil() },
            EventPayload::MessagePinUpdated { message_id: MessageId::nil(), pinned: false, pin: None },
            EventPayload::ToolCallOutputDelta { tool_call_id: "a:b".into(), delta: "😀\n\0".into() },
            EventPayload::ToolCallCompleted {
                tool_call_id: "a:b".into(),
                output: serde_json::json!({ "nested": [null, true, "x".repeat(1024 * 1024)] }),
                output_omitted: false,
                stream_recoverable: false,
                is_error: false,
                result_unknown: false,
            },
            EventPayload::AssistantTextDelta { message_id: MessageId::nil(), origin: Default::default(), delta: "é".into() },
            EventPayload::AssistantThinkingDelta { message_id: MessageId::nil(), origin: Default::default(), delta: String::new() },
            EventPayload::AssistantThinkingCompleted { message_id: MessageId::nil(), origin: Default::default() },
            EventPayload::AssistantMessageCompleted {
                message_id: MessageId::nil(),
                origin: Default::default(),
                text: "done".into(),
                thinking: None,
            },
            EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "notice".into(), data: None, problem: None },
            EventPayload::TurnFailed {
                error: "Invalid API key".into(),
                problem: Some(crate::rpc::Problem::new(crate::rpc::ProblemKind::SignedOut, "Invalid API key")),
                usage: None,
                cost_usd: None,
            },
            EventPayload::ProviderUsageUpdated { usage: Default::default() },
            EventPayload::IdleCompactionStarted {
                context_tokens: 240_000,
                cache_expires_at: DateTime::<Utc>::default(),
                cache_ttl_seconds: Some(3600),
            },
            EventPayload::ProviderCommandsUpdated { commands: Vec::new() },
            EventPayload::WorkspaceReverted {
                to_turn_id: TurnId::nil(),
                commit: "abc".into(),
                files_restored: true,
                conversation: RewindConversation::Forked,
                removed_turn_ids: Vec::new(),
            },
            EventPayload::OutsideRepoChanged {
                repos: vec![OutsideRepoChange {
                    repo: "infra".into(),
                    name: "infra".into(),
                    source_path: "/work/acme/infra".into(),
                    dirty_files: 2,
                    head_moved: false,
                }],
            },
            EventPayload::OutsideEditsDetected {
                edits: OutsideEdits { files: 2, folders: vec!["/work/other".into()], more_folders: false },
            },
            EventPayload::PullRequestLinked {
                link: PullRequestLink {
                    owner: "acme".into(),
                    repo: "app".into(),
                    number: 7,
                    url: "https://github.com/acme/app/pull/7".into(),
                    reason: PullRequestLinkReason::Created,
                },
            },
            EventPayload::ThreadMessageResolved { message_id: MessageId::nil(), resolution: HeldResolution::Dismissed },
            EventPayload::ContextRotationStarted {
                rotation_id: "r1".into(),
                reason: RotationReason::HarnessSwitch,
                used_tokens: 210_000,
                window_tokens: Some(1_000_000),
            },
            EventPayload::ContextRotated {
                rotation_id: "r1".into(),
                reason: RotationReason::Budget,
                handoff: None,
                handoff_status: HandoffStatus::Missing { why: "timed out".into() },
                carried: RotationCarried::default(),
                from: HarnessRef { kind: ProviderKind::ClaudeCode, model: None },
                to: HarnessRef { kind: ProviderKind::Codex, model: Some("gpt".into()) },
                session_kept: false,
            },
            EventPayload::HandoffEdited { rotation_id: "r1".into(), text: "## Goals".into() },
            EventPayload::BackgroundCompactionSwitched {
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                previous_session_id: "s1".into(),
                session_id: "s2".into(),
                context_tokens_before: 700_000,
                context_tokens_after: Some(40_000),
                tail_turns: 1,
                cost_usd: Some(0.42),
            },
            EventPayload::BackgroundCompactionDiscarded {
                reason: BackgroundCompactionDiscard::Reverted,
                context_tokens_before: 700_000,
                cost_usd: None,
            },
            EventPayload::SessionCleared {
                previous_session_id: Some("s1".into()),
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            },
            EventPayload::TurnSettingsChanged {
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: Some("gpt".into()),
                effort: Some("high".into()),
                previous_model: None,
                previous_effort: Some("low".into()),
            },
            EventPayload::TurnContextChanged {
                permission_mode: Some(PermissionMode::FullAccess),
                previous_permission_mode: Some(PermissionMode::Supervised),
                branch: Some("feat/login".into()),
                previous_branch: Some("main".into()),
            },
            EventPayload::HistoryImported {
                from_machine: "m-1".into(),
                from_machine_name: "Mac".into(),
                from_thread: ThreadId::nil(),
                from_title: "Fix login".into(),
                items: vec![crate::HistoryItem { role: crate::HistoryRole::User, text: "hi".into(), at: None, tool: None }],
                omitted: 0,
            },
            EventPayload::ThreadMessageHeld {
                message: ThreadMessageRecord {
                    id: MessageId::nil(),
                    operation_id: uuid::Uuid::nil(),
                    from_thread_id: None,
                    to_thread_id: ThreadId::nil(),
                    purpose: ThreadMessagePurpose::Question,
                    reply_to: None,
                    body: "hi".into(),
                    delivery: ThreadMessageDelivery::Queue,
                    state: ThreadMessageState::Held,
                    held_reason: Some("permission".into()),
                    created_at: chrono::Utc::now(),
                    updated_at: chrono::Utc::now(),
                },
            },
            EventPayload::ThreadMessageUpdated {
                message: ThreadMessageRecord {
                    id: MessageId::nil(),
                    operation_id: uuid::Uuid::nil(),
                    from_thread_id: Some(ThreadId::nil()),
                    to_thread_id: ThreadId::nil(),
                    purpose: ThreadMessagePurpose::Message,
                    reply_to: None,
                    body: "hi".into(),
                    delivery: ThreadMessageDelivery::Queue,
                    state: ThreadMessageState::Delivered,
                    held_reason: None,
                    created_at: chrono::Utc::now(),
                    updated_at: chrono::Utc::now(),
                },
            },
            EventPayload::PalMentionSent {
                message_id: MessageId::nil(),
                message: UserMessage::text("@Riri check this"),
                pal_mentions: vec![crate::ThreadPalMention { pal_id: uuid::Uuid::from_u128(1), display_name: "Riri".into() }],
                reply_to_consultation_id: None,
            },
            EventPayload::PalConsultationStarted {
                consultation_id: uuid::Uuid::from_u128(2),
                source_message_id: MessageId::nil(),
                pal_id: uuid::Uuid::from_u128(1),
                pal_name: "Riri".into(),
                pal_avatar: Some(crate::PalAvatar::Emoji { emoji: "🦊".into() }),
                pal_hue: Some(24),
                lane_thread_id: ThreadId::from_u128(3),
                lane_turn_id: Some(TurnId::from_u128(4)),
            },
            EventPayload::PalConsultationDelta {
                consultation_id: uuid::Uuid::from_u128(2),
                pal_id: uuid::Uuid::from_u128(1),
                text_delta: Some("Checking".into()),
                tool_activity: Some(crate::PalConsultationToolActivity {
                    id: "t1".into(),
                    name: "read_file".into(),
                    summary: "README.md".into(),
                    completed: false,
                    is_error: false,
                }),
            },
            EventPayload::PalConsultationCompleted {
                consultation_id: uuid::Uuid::from_u128(2),
                pal_id: uuid::Uuid::from_u128(1),
                status: crate::PalConsultationStatus::Completed,
                text: "Looks good.".into(),
                error: None,
                duration_ms: Some(123),
                tools: vec![crate::PalConsultationToolActivity {
                    id: "t1".into(),
                    name: "read_file".into(),
                    summary: "README.md".into(),
                    completed: true,
                    is_error: false,
                }],
            },
        ];
        for event in examples {
            let wire = serde_json::to_value(&event).unwrap();
            let tag: &'static str = event.kind();
            assert_eq!(wire["kind"].as_str(), Some(tag));
            assert!(EventPayload::is_known_kind(tag), "{tag} is known to this build");
            let restored: EventPayload = serde_json::from_value(wire).unwrap();
            assert_eq!(restored.kind(), tag);
        }
        assert!(!EventPayload::is_known_kind("future_kind"));
    }

    #[test]
    fn legacy_tool_completion_defaults_to_full_output() {
        let payload: EventPayload = serde_json::from_value(serde_json::json!({
            "kind": "tool_call_completed",
            "tool_call_id": "legacy",
            "output": "ok",
            "is_error": false,
        }))
        .unwrap();
        assert!(matches!(payload, EventPayload::ToolCallCompleted { output_omitted: false, stream_recoverable: false, .. }));
    }
}
