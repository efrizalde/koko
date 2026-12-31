import type { ProviderUsage } from "./types.ts"
import { mediaSource } from "./responseImages.ts"
import { backgroundCompactionDiscardedText, backgroundCompactionText, harnessCompaction } from "./compaction.ts"
import { hookWarningOf, hookWarningTitle, type HookWarning } from "./hookWarnings.ts"
import { appendAccountNotice, foldAccountNotices } from "./accountNotices.ts"
import { applyMessagePinEvent, sortMessagePins } from "./messagePins.ts"
import { extractPalMentions } from "./composerTokens.ts"
import { openingGapFilled } from "./historyPaging.ts"
// Client-side transcript projection. Seeds from `threads.get`, then folds live
// `ThreadEvent`s into blocks the views render directly.

import type {
  McpApp,
  Problem,
  ApprovalDecision,
  ApprovalRequest,
  Checkpoint,
  EventOrigin,
  ForkConversation,
  ForkEnvironment,
  HandoffStatus,
  HarnessRef,
  HistoryItem,
  JsonValue,
  MessageId,
  NoticeLevel,
  OutsideEdits,
  OutsideRepoChange,
  PalAvatar,
  PalConsultationStatus,
  PalConsultationToolActivity,
  PalId,
  PermissionMode,
  ProviderKind,
  PullRequestLink,
  RequestAnswerer,
  RewindConversation,
  RotationCarried,
  RotationReason,
  RuntimeTask,
  SessionReleaseReason,
  StopReason,
  Thread,
  ThreadEvent,
  ThreadId,
  ThreadPalMention,
  ThreadsGetResult,
  TranscriptOpeningGap,
  ToolCall,
  TranscriptEntry,
  TurnId,
  Usage,
  UserMessage,
} from "./types.ts"

export type Block =
  | { kind: "visual"; id: string; turnId: TurnId; at: string; seq: number; visual: import("./types.ts").HtmlVisual; answer?: import("./types.ts").VisualAnswerRecord | null }
  | { kind: "browser_open"; id: string; turnId: TurnId; at: string; seq: number; request: import("./types.ts").BrowserOpenRequest; resolution: import("./types.ts").BrowserOpenResolution | null }
  | { kind: "image"; id: string; turnId: TurnId; at: string; seq: number; source: string }
  | { kind: "user"; id: string; turnId: TurnId; at: string; seq: number; message: UserMessage; steered?: boolean; interactionMode?: import("./types.ts").InteractionMode; pal_mentions?: ThreadPalMention[] }
  | PalConsultationBlock
  | {
      kind: "assistant"
      id: string
      turnId: TurnId
      at: string
      seq: number
      origin: EventOrigin
      /** Canonical provider message id shared by its ordered render segments. */
      messageId: string
      /** Stable render segment opened after a row-making event. */
      segment: number
      text: string
      thinking: string
      /** The provider closed this segment's reasoning; text or tools may follow. */
      thinkingComplete?: boolean
      complete: boolean
    }
  | {
      kind: "tool"
      id: string
      turnId: TurnId
      at: string
      seq: number
      origin: EventOrigin
      call: ToolCall
      stream: string
      streamRecoverable?: boolean
      streamOmitted?: boolean
      output: JsonValue | null
      outputOmitted?: boolean
      isError: boolean
      /** The call never returned a result, so whether it ran is unknown. */
      resultUnknown?: boolean
      complete: boolean
      /** The MCP App this call opened: the transcript shows the app in place of the call. */
      mcpApp?: McpApp
    }
  | { kind: "runtime_task"; id: string; turnId: TurnId; at: string; seq: number; task: RuntimeTask }
  | { kind: "approval"; id: string; turnId: TurnId; at: string; seq: number; approval: ApprovalRequest; decision: ApprovalDecision | null; auto?: boolean; /** The delegating agent that answered for the user. */ answeredBy?: RequestAnswerer }
  | { kind: "notice"; id: string; turnId: TurnId; at: string; seq: number; level: NoticeLevel; text: string; /** What the daemon attached (a fork notice carries its machine and thread). */ data?: JsonValue | null; /** What an error notice means, when the daemon could tell. */ problem?: Problem; /** Set on a hook warning: every hook of the call that gave no answer, folded into this one row. */ hooks?: HookWarning[] }
  | {
      kind: "turn_end"
      id: string
      turnId: TurnId
      at: string
      seq: number
      stopReason: StopReason
      usage: Usage
      costUsd: number | null
      durationMs: number
      terminalMessageId: string | null
      /** A late report reopened this settled response as its own segment at
       * this time; the segment's elapsed time counts from here. Live only:
       * a reload derives the segment from the work after this end. */
      resumedAt?: string
      resumedSeq?: number
      error: string | null
      /** What `error` means (signed out, rate limited, ...), when the daemon could tell. */
      problem?: Problem
      /** The figures are what a failed attempt reported, so they may be incomplete. */
      partial?: boolean
    }
  | { kind: "reverted"; id: string; turnId: TurnId; at: string; seq: number; commit: string; /** False for a conversation-only rewind: files stayed as they were. */ filesRestored: boolean; conversation: RewindConversation; /** Turns this rewind removed, when the daemon recorded them. */ removedTurnIds?: TurnId[] }
  | {
      /** A Coordinator context refresh: `pending` while the old session writes its handoff. */
      kind: "rotation"
      id: string
      turnId: TurnId
      at: string
      seq: number
      rotationId: string
      reason: RotationReason
      pending: boolean
      usedTokens: number
      windowTokens: number | null
      handoff: string | null
      handoffStatus: HandoffStatus | null
      /** The user edited the handoff after the refresh. */
      edited: boolean
      carried: RotationCarried | null
      from: HarnessRef | null
      to: HarnessRef | null
    }
  | {
      /** What a thread moved here with "Continue on…" said and did on its first machine: shown collapsed as "Earlier on <machine>". */
      kind: "history"
      id: string
      turnId: TurnId
      at: string
      seq: number
      fromMachine: string
      fromMachineName: string
      fromThread: string
      fromTitle: string
      items: HistoryItem[]
      /** Older items left out to fit the size cap. */
      omitted: number
    }
  /** `/clear`: a fresh provider session began after this turn ("New session"). */
  | { kind: "session_cleared"; id: string; turnId: TurnId; at: string; seq: number }
  /** This thread forked from another thread after this turn: history above is copied, below is the fork's own. */
  | {
      kind: "forked"
      id: string
      turnId: TurnId
      at: string
      seq: number
      sourceThreadId: ThreadId
      sourceTurnId: TurnId
      sourceTitle: string
      conversation: ForkConversation
      environment: ForkEnvironment
    }
  /** The model or effort changed before the next turn, on the same account ("Opus 5.5 · High"). */
  | { kind: "settings_changed"; id: string; turnId: TurnId; at: string; seq: number; change: SettingsChange }
  /** The permission mode or branch changed before the next turn; each pair only when that part changed. */
  | { kind: "context_changed"; id: string; turnId: TurnId; at: string; seq: number; permissionMode: PermissionMode | null; previousPermissionMode: PermissionMode | null; branch: string | null; previousBranch: string | null }
  /** A held send's agent finished updating before the next turn. */
  | { kind: "agent_updated"; id: string; turnId: TurnId; at: string; seq: number; provider: ProviderKind }
  /** Deselected repositories of a group worktree thread changed outside its worktree during this turn. */
  | { kind: "outside_repo_changed"; id: string; turnId: TurnId; at: string; seq: number; repos: OutsideRepoChange[] }
  /** This turn's tool records show edits outside the thread's folder, which its diff cannot show. */
  | { kind: "outside_edits_detected"; id: string; turnId: TurnId; at: string; seq: number; edits: OutsideEdits }
  /** A pull request this turn created or pushed to: clients draw a live card under the turn. */
  | { kind: "pull_request"; id: string; turnId: TurnId; at: string; seq: number; link: PullRequestLink }
  | IdleCompactionBlock

export interface PalConsultationBlock {
  kind: "pal_consultation"
  id: string
  consultationId: string
  sourceMessageId: MessageId
  turnId: TurnId
  at: string
  seq: number
  palId: PalId
  palName: string
  palAvatar?: PalAvatar | null
  palHue?: number | null
  laneThreadId: ThreadId
  text: string
  status: PalConsultationStatus
  error?: string | null
  durationMs?: number | null
  tools: PalConsultationToolActivity[]
}

/** Koko compacted a thread left idle before its prompt cache expired. Shown as
 * one notice row in place of the turn's `/compact` message and the harness's
 * compaction notices. */
export interface IdleCompactionBlock {
  kind: "idle_compaction"
  id: string
  turnId: TurnId
  at: string
  seq: number
  /** Context size when Koko decided to compact. */
  contextTokens: number
  /** Context size after the compaction, when the harness reported it. */
  contextAfter: number | null
  /** When the prompt cache would have expired. */
  cacheExpiresAt: string
  /** How long that cache lived after a request, when known. */
  cacheTtlSeconds: number | null
  /** When the compaction turn ended; `null` while it runs. */
  finishedAt: string | null
  /** The compaction turn failed or was stopped. */
  failed: boolean
}

export interface ThreadState {
  notes?: import("./types.ts").ThreadNotes
  /** Pinned messages in transcript order. */
  pins?: import("./types.ts").MessagePin[]
  /** The thread's persistent goal (#114); `null` when none is set. */
  goal?: import("./types.ts").ThreadGoal | null
  thread: Thread | null
  blocks: Block[]
  pendingQuestions?: import("./types.ts").AsyncQuestionRequest[]
  pendingApprovals: ApprovalRequest[]
  checkpoints: Checkpoint[]
  providerCommands?: import("./types.ts").ProviderCommand[]
  providerUsage?: ProviderUsage
  /** The meter has no fresh figure: "unknown" after a compaction, "cleared" for a fresh session. Absent once the agent reports context again. */
  contextMeter?: "unknown" | "cleared"
  subagentMessages?: import("./types.ts").SubagentMessage[]
  lastSeq: number
  loaded: boolean
  nextBeforeSeq?: number | null
  loadingEarlier?: boolean
  /** The skipped middle of an opening page's one long turn (#532), until paging fills it. */
  openingGap?: TranscriptOpeningGap | null
}

export const emptyThreadState = (): ThreadState => ({
  pins: [],
  goal: null,
  thread: null,
  blocks: [],
  pendingApprovals: [],
  checkpoints: [],
  lastSeq: 0,
  loaded: false,
  nextBeforeSeq: null,
  loadingEarlier: false,
})

export function seedFromGet(res: ThreadsGetResult, prev?: ThreadState): ThreadState {
  return {
    notes: res.notes,
    // A transcript-only page omits pins; keep what the open state folded.
    pins: res.pins !== undefined ? sortMessagePins(res.pins) : prev?.pins ?? [],
    // A full page answers the goal explicitly (`null` for none); only an
    // older daemon omits it, and then the folded state stands.
    goal: res.goal !== undefined ? res.goal : prev?.goal ?? null,
    subagentMessages: prev?.subagentMessages,
    providerCommands: res.provider_commands ?? [],
    providerUsage: res.provider_usage ?? {},
    thread: res.thread,
    blocks: settleIdleCompactions(foldCompactionNotices(foldAccountNotices(foldRetryNotices(foldHookNotices(res.transcript.map(entryToBlock).filter((b): b is Block => !!b)))))),
    pendingApprovals: res.pending_approvals,
    pendingQuestions: res.pending_questions ?? [],
    checkpoints: prev?.checkpoints ?? [],
    lastSeq: res.thread.last_seq,
    loaded: true,
    nextBeforeSeq: res.next_before_seq ?? null,
    loadingEarlier: false,
    openingGap: res.opening_gap ?? null,
  }
}

/** Merge an older page at its frozen sequence, then replay in-flight updates. */
export function prependThreadHistory(base: ThreadState, page: ThreadsGetResult, events: ThreadEvent[], visible: ThreadState = base): ThreadState {
  const key = (block: Block) => `${block.kind}:${block.id}`
  const byId = new Map(base.blocks.map((block) => [key(block), block]))
  for (const block of seedFromGet(page).blocks) {
    const current = byId.get(key(block))
    // A previously unloaded beginning repairs a partial live row.
    if (!current || current.seq > block.seq) byId.set(key(block), block)
  }
  const gap = base.openingGap ?? null
  let next = { ...base, blocks: [...byId.values()].sort((a, b) => a.seq - b.seq), nextBeforeSeq: page.next_before_seq ?? null, loadingEarlier: false, openingGap: openingGapFilled(gap, page.next_before_seq) ? null : gap ?? null }
  for (const event of events) next = { ...applyEvent(next, event), nextBeforeSeq: next.nextBeforeSeq, loadingEarlier: false, openingGap: next.openingGap }
  // A wait on the older page and its end on the newer one are one line.
  next.blocks = foldCompactionNotices(foldRetryNotices(foldAccountNotices(next.blocks)))
  const currentById = new Map(visible.blocks.map((block) => [key(block), block]))
  next.blocks = next.blocks.map((block) => {
    const current = currentById.get(key(block))
    return current && (current === block || JSON.stringify(current) === JSON.stringify(block)) ? current : block
  })
  return next
}

/** Preserve controls and sequence metadata, but make missing history explicit. */
export function compactThreadState(state: ThreadState): ThreadState {
  if (!state.loaded && state.blocks.length === 0 && state.checkpoints.length === 0) return state
  return { ...state, blocks: [], checkpoints: [], loaded: false }
}

/** Background streaming never concatenates text, copies tool output or builds
 * historical rows. Opening the thread hydrates the authoritative transcript. */
export function applyBackgroundEvent(state: ThreadState, event: ThreadEvent): ThreadState {
  if (event.seq <= state.lastSeq) return state
  const compact = compactThreadState(state)
  switch (event.kind) {
    case "thread_created": case "thread_updated": case "thread_archived":
    case "thread_notes_updated": case "message_pin_updated": case "thread_goal_updated":
    case "approval_requested": case "user_input_requested": case "approval_resolved":
    case "async_questions_requested": case "async_questions_answered":
    case "provider_commands_updated": case "provider_usage_updated": case "session_transitioned": case "context_rotated": case "session_cleared": case "provider_notice": case "background_compaction_switched": case "turn_completed": case "turn_failed":
    case "interaction_mode_changed":
    case "subagent_message_updated":
      return compactThreadState(applyEvent(compact, event))
    default:
      return { ...compact, lastSeq: event.seq }
  }
}

function entryToBlock(e: TranscriptEntry): Block | null {
  switch (e.role) {
    case "visual": return { kind: "visual", id: e.visual.id, turnId: e.turn_id, at: e.at, seq: e.seq, visual: e.visual, answer: e.answer ?? null }
    case "browser_open": return { kind: "browser_open", id: e.request.id, turnId: e.turn_id, at: e.at, seq: e.seq, request: e.request, resolution: e.resolution ?? null }
    case "image": return e.origin.kind === "root" ? { kind: "image", id: e.id, turnId: e.turn_id, at: e.at, seq: e.seq, source: e.media ? mediaSource(e.media) : e.source } : null
    case "approval":
      return { kind: "approval", id: `approval:${e.approval.id}`, turnId: e.turn_id, at: e.approval.created_at, seq: e.seq ?? 0, approval: e.approval, decision: e.decision ?? null, ...(e.auto ? { auto: true } : {}), ...(e.answered_by ? { answeredBy: e.answered_by } : {}) }
    case "user":
      return { kind: "user", id: e.id, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, message: e.message, interactionMode: e.interaction_mode, ...(e.pal_mentions?.length ? { pal_mentions: e.pal_mentions } : {}) }
    case "pal_consultation":
      return {
        kind: "pal_consultation",
        id: e.id,
        consultationId: e.id,
        sourceMessageId: e.source_message_id,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        palId: e.pal_id,
        palName: e.pal_name,
        palAvatar: e.pal_avatar ?? null,
        palHue: e.pal_hue ?? null,
        laneThreadId: e.lane_thread_id,
        text: e.text,
        status: e.status,
        error: e.error ?? null,
        durationMs: e.duration_ms ?? null,
        tools: e.tools ?? [],
      }
    case "assistant": {
      const origin = e.origin ?? ROOT_ORIGIN
      if (origin.kind !== "root") return null
      const segment = e.segment ?? 0
      return { kind: "assistant", id: `${e.id}#${segment}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, origin, messageId: e.id, segment, text: e.text, thinking: e.thinking ?? "", thinkingComplete: e.thinking_complete ?? false, complete: e.complete }
    }
    case "tool_call":
      return {
        kind: "tool",
        id: `tool:${e.call.id}`,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        origin: e.origin ?? ROOT_ORIGIN,
        call: e.call,
        stream: "",
        streamRecoverable: e.stream_omitted ?? false,
        streamOmitted: e.stream_omitted ?? false,
        output: e.output ?? null,
        outputOmitted: e.output_omitted ?? false,
        isError: e.is_error,
        resultUnknown: e.result_unknown ?? false,
        complete: e.complete,
        ...(e.mcp_app ? { mcpApp: e.mcp_app } : {}),
      }
    case "runtime_task":
      return { kind: "runtime_task", id: `task:${e.task.id}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? e.task.started_seq ?? 0, task: e.task }
    case "notice": {
      const idle = idleCompactionData(e.data)
      if (idle) return idleCompactionBlock(e.turn_id, e.at, e.seq ?? 0, idle.contextTokens, idle.cacheExpiresAt, idle.cacheTtlSeconds)
      return noticeBlock(e.turn_id, e.at, e.seq ?? 0, e.level, e.text, e.data, e.problem)
    }
    case "reverted":
      return { kind: "reverted", id: `revert:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, commit: e.commit, filesRestored: e.files_restored ?? true, conversation: e.conversation ?? "forked", removedTurnIds: e.removed_turn_ids }
    case "rotation":
      return {
        kind: "rotation",
        id: `rotation:${e.rotation_id}`,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        rotationId: e.rotation_id,
        reason: e.reason,
        pending: e.pending,
        usedTokens: e.used_tokens,
        windowTokens: e.window_tokens ?? null,
        handoff: e.handoff ?? null,
        handoffStatus: e.handoff_status ?? null,
        edited: e.edited ?? false,
        carried: e.carried ?? null,
        from: e.from ?? null,
        to: e.to ?? null,
      }
    case "history":
      return {
        kind: "history",
        id: `history:${e.seq}`,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        fromMachine: e.from_machine,
        fromMachineName: e.from_machine_name,
        fromThread: e.from_thread,
        fromTitle: e.from_title,
        items: e.items,
        omitted: e.omitted ?? 0,
      }
    case "outside_repo_changed":
      return { kind: "outside_repo_changed", id: `outside:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, repos: e.repos }
    case "outside_edits_detected":
      return { kind: "outside_edits_detected", id: `outside-edits:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, edits: e.edits }
    case "pull_request_linked":
      return { kind: "pull_request", id: pullRequestBlockId(e.turn_id, e.link), turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, link: e.link }
    case "session_cleared":
      return { kind: "session_cleared", id: `cleared:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0 }
    case "forked":
      return {
        kind: "forked",
        id: `forked:${e.seq}`,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        sourceThreadId: e.source_thread_id,
        sourceTurnId: e.source_turn_id,
        sourceTitle: e.source_title,
        conversation: e.conversation,
        environment: e.environment,
      }
    case "settings_changed":
      return { kind: "settings_changed", id: `settings:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, change: settingsChangeOf(e) }
    case "context_changed":
      return contextChangedBlock(e.turn_id, e.at, e.seq ?? 0, e)
    case "agent_updated":
      return { kind: "agent_updated", id: `agent-updated:${e.seq}`, turnId: e.turn_id, at: e.at, seq: e.seq ?? 0, provider: e.provider }
    case "turn_summary":
      return {
        kind: "turn_end",
        id: `end:${e.turn_id}:${e.seq ?? 0}`,
        turnId: e.turn_id,
        at: e.at,
        seq: e.seq ?? 0,
        stopReason: e.stop_reason,
        usage: e.usage,
        costUsd: e.cost_usd ?? null,
        durationMs: e.duration_ms,
        terminalMessageId: e.terminal_message_id ?? null,
        error: e.error ?? null,
        ...(e.problem ? { problem: e.problem } : {}),
        ...(e.partial ? { partial: true } : {}),
      }
    default:
      return null
  }
}

const ROOT_ORIGIN = { kind: "root" } as const satisfies EventOrigin

/** Fold one event. Returns the same object when nothing changed. */
export function applyEvent(state: ThreadState, ev: ThreadEvent): ThreadState {
  if (ev.seq <= state.lastSeq) return state
  const at = ev.at
  let blocks = state.blocks
  // Claude Code can finish a provisional foreground result while a background
  // agent is still running, then resume the root assistant from an internal
  // task notification. Older daemons persisted that continuation without a
  // turn id. Recover it onto the most recent turn instead of creating a second
  // anonymous "Worked" group.
  const turnId = ev.turn_id ?? (isAssistantEvent(ev) || ev.kind === "tool_call_started" ? latestTurnId(blocks) : "")
  // Assistant output recorded after a rewind for a turn the rewind removed
  // was still in flight when the rewind committed. Skip only that text,
  // those completions, and those async questions (the cursor still
  // advances): a rolled-back reply must not reappear, a late completion
  // must not empty a replacement reply that reused its message id, and a
  // late question must not return as a card the person can answer. Output
  // with no turn attribution once a replacement turn has started cannot be
  // matched and is left as is.
  let removed: ReadonlySet<TurnId> | undefined
  if (
    (isAssistantEvent(ev) || ev.kind === "async_questions_requested" || ev.kind === "assistant_thinking_completed" || ev.kind === "assistant_message_blocks_recovered" || ev.kind === "image_received" || ev.kind === "html_published" || ev.kind === "browser_open_requested") &&
  // those approval requests, and those completions (the cursor still
  // advances): a rolled-back reply must not reappear, and a late
  // completion must not empty a replacement
  // was still in flight when the rewind committed. Skip only that text, those
  // page requests, and those completions (the cursor still advances): a rolled-back reply
  // visuals, and those completions (the cursor still advances): a rolled-back reply
  // must not reappear, and a late completion must not empty a replacement
  // reply that reused its message id. Output with no turn attribution once
  // a replacement turn has started cannot be matched and is left as is.
  let removed: ReadonlySet<TurnId> | undefined
  if (
    (isAssistantEvent(ev) || ev.kind === "approval_requested" || ev.kind === "user_input_requested" || ev.kind === "approval_auto_allowed" || ev.kind === "assistant_thinking_completed" || ev.kind === "assistant_message_blocks_recovered" || ev.kind === "image_received" || ev.kind === "html_published" || ev.kind === "browser_open_requested") &&
    (!("origin" in ev) || !ev.origin || ev.origin.kind === "root")
  ) {
    removed = removedByHistory.get(blocks) ?? removedTurnIdSet(blocks)
    const owner = ev.kind === "browser_open_requested" ? (ev.turn_id ?? latestTurnId(blocks)) : turnId
    if (removed.has(owner)) return { ...state, lastSeq: ev.seq }
  }
  // Output after a settled response (a late background report, scoped or
  // from an older daemon without a turn id) opens its own segment in
  // `groupTurns`; the settled response keeps its answer and fold.
  // A retry row is transient: the first root output after it, or the turn
  // completing, means the retry landed, so the row clears instead of
  // sitting in the thread as if the limit still held. A turn that gives
  // up keeps its row beside the failure.
  if (
    (isAssistantEvent(ev) || ev.kind === "tool_call_started" || ev.kind === "turn_completed") &&
    (!("origin" in ev) || !ev.origin || ev.origin.kind === "root")
  ) {
    blocks = clearRetryNotices(blocks, turnId)
  }
  let pendingQuestions = state.pendingQuestions ?? []
  let pending = state.pendingApprovals
  let checkpoints = state.checkpoints
  let thread = state.thread
  let notes = state.notes
  let pins = state.pins ?? []
  let goal = state.goal ?? null

  switch (ev.kind) {
    case "message_pin_updated":
      pins = applyMessagePinEvent(pins, ev)
      break
    case "thread_notes_updated":
      if (!notes || ev.notes.revision >= notes.revision) notes = ev.notes
      break
    case "thread_goal_updated":
      // Whole-record replace; a clear carries no goal. No transcript row.
      goal = ev.goal ?? null
      break
    case "message_steered":
      if (!blocks.some((block) => block.kind === "user" && block.id === ev.message_id)) blocks = [...blocks, { kind: "user", id: ev.message_id, turnId, at, seq: ev.seq, message: ev.message, steered: true }]
      break
    case "thread_created":
    case "thread_updated":
      thread = ev.thread
      break
    case "thread_archived":
      if (thread) thread = { ...thread, status: "archived" }
      break
    case "interaction_mode_changed":
      // The daemon approved-plan flip: a Plan composer leaves Plan only
      // for this server-issued reason, never for an ordinary toggle.
      if (thread && ev.reason === "plan_approved" && (thread.interaction_mode ?? "default") === "plan")
        thread = { ...thread, interaction_mode: ev.mode }
      break
    case "async_questions_requested":
      if (!pendingQuestions.some((request) => request.id === ev.request.id)) pendingQuestions = [...pendingQuestions, ev.request]
      break
    case "async_questions_answered":
      pendingQuestions = pendingQuestions.filter((request) => request.id !== ev.request_id)
      if (!blocks.some((block) => block.kind === "user" && block.id === ev.message_id)) blocks = [...blocks, { kind: "user", id: ev.message_id, turnId, at, seq: ev.seq, message: ev.message }]
      break
    case "turn_resumed": {
      // The settled response stays settled; the report opens its own
      // segment, timed from the resume.
      let lastEnd = -1
      blocks.forEach((block, index) => {
        if (block.kind === "turn_end" && block.turnId === turnId) lastEnd = index
      })
      if (lastEnd >= 0) {
        const end = blocks[lastEnd]!
        if (end.kind === "turn_end") blocks = replaceAt(blocks, lastEnd, { ...end, resumedAt: at, resumedSeq: ev.seq })
      }
      break
    }
    case "turn_started": {
      // A retried user message that was already written, written again
      // under its own id: the new copy supersedes the old one and the
      // errors between them, so exactly one question and the latest error
      // show, even when this send then fails. Only the current turn is
      // touched: a copy behind a newer question (a split batch reaching
      // back) stays as it is.
      const old = blocks.findIndex((block) => block.kind === "user" && block.id === ev.message_id)
      if (old >= 0 && blocks.slice(old + 1).some((block) => block.kind === "user")) break
      if (old >= 0)
        blocks = blocks.filter((block, index) => index !== old && !(index > old && block.kind === "turn_end" && block.error))
      blocks = [...blocks, { kind: "user", id: ev.message_id, turnId, at, seq: ev.seq, message: ev.message, interactionMode: ev.interaction_mode }]
      break
    }
    case "pal_mention_sent":
      if (!blocks.some((block) => block.kind === "user" && block.id === ev.message_id)) {
        blocks = [...blocks, { kind: "user", id: ev.message_id, turnId: turnId || ev.message_id, at, seq: ev.seq, message: ev.message, ...(ev.pal_mentions?.length ? { pal_mentions: ev.pal_mentions } : {}) }]
      }
      break
    case "pal_consultation_started":
      if (!blocks.some((block) => block.kind === "pal_consultation" && block.consultationId === ev.consultation_id)) {
        blocks = [...blocks, {
          kind: "pal_consultation",
          id: ev.consultation_id,
          consultationId: ev.consultation_id,
          sourceMessageId: ev.source_message_id,
          turnId: turnId || ev.source_message_id,
          at,
          seq: ev.seq,
          palId: ev.pal_id,
          palName: ev.pal_name,
          palAvatar: ev.pal_avatar ?? null,
          palHue: ev.pal_hue ?? null,
          laneThreadId: ev.lane_thread_id,
          text: "",
          status: "running",
          error: null,
          durationMs: null,
          tools: [],
        }]
      }
      break
    case "pal_consultation_delta": {
      const idx = blocks.findIndex((block) => block.kind === "pal_consultation" && block.consultationId === ev.consultation_id)
      const current = idx >= 0 ? blocks[idx] : undefined
      if (current?.kind === "pal_consultation") {
        let tools = current.tools
        if (ev.tool_activity) {
          const toolIdx = tools.findIndex((tool) => tool.id === ev.tool_activity!.id)
          tools = toolIdx >= 0 ? replaceAt(tools, toolIdx, ev.tool_activity) : [...tools, ev.tool_activity]
        }
        blocks = replaceAt(blocks, idx, {
          ...current,
          text: ev.text_delta ? current.text + ev.text_delta : current.text,
          tools,
        })
      }
      break
    }
    case "pal_consultation_completed": {
      const idx = blocks.findIndex((block) => block.kind === "pal_consultation" && block.consultationId === ev.consultation_id)
      const current = idx >= 0 ? blocks[idx] : undefined
      if (current?.kind === "pal_consultation") {
        blocks = replaceAt(blocks, idx, {
          ...current,
          status: ev.status,
          text: ev.status === "stopped" && !ev.text ? current.text : ev.text,
          error: ev.error ?? null,
          durationMs: ev.duration_ms ?? null,
          tools: ev.tools?.length ? ev.tools : current.tools,
        })
      }
      break
    }
    case "image_received":
      if (ev.turn_id && ev.origin.kind === "root" && !blocks.some((block) => block.kind === "image" && block.id === ev.id && block.turnId === ev.turn_id)) blocks = [...blocks, { kind: "image", id: ev.id, turnId: ev.turn_id, at, seq: ev.seq, source: ev.media ? mediaSource(ev.media) : ev.source }]
      break
    case "assistant_text_delta": {
      const origin = ev.origin ?? ROOT_ORIGIN
      if (origin.kind !== "root") break
      const messageId = ev.turn_id == null ? continuationMessageId(blocks, turnId, ev.message_id) : ev.message_id
      const idx = findOpenAssistantSegment(blocks, turnId, messageId, origin)
      if (idx !== -1) {
        const b = blocks[idx]!
        if (b.kind === "assistant") blocks = replaceAt(blocks, idx, { ...b, text: b.text + ev.delta })
      } else {
        const segment = nextAssistantSegment(blocks, messageId, origin)
        blocks = [...blocks, { kind: "assistant", id: `${messageId}#${segment}`, turnId, at, seq: ev.seq, origin, messageId, segment, text: ev.delta, thinking: "", complete: false }]
      }
      break
    }
    case "assistant_thinking_delta": {
      const origin = ev.origin ?? ROOT_ORIGIN
      if (origin.kind !== "root") break
      const messageId = ev.turn_id == null ? continuationMessageId(blocks, turnId, ev.message_id) : ev.message_id
      const idx = findOpenAssistantSegment(blocks, turnId, messageId, origin)
      if (idx !== -1) {
        const b = blocks[idx]!
        if (b.kind === "assistant") blocks = replaceAt(blocks, idx, { ...b, thinking: b.thinking + ev.delta, thinkingComplete: false })
      } else {
        const segment = nextAssistantSegment(blocks, messageId, origin)
        blocks = [...blocks, { kind: "assistant", id: `${messageId}#${segment}`, turnId, at, seq: ev.seq, origin, messageId, segment, text: "", thinking: ev.delta, complete: false }]
      }
      break
    }
    case "assistant_thinking_completed": {
      // Reasoning streams into the open tail segment; any later row already
      // ended the earlier segments.
      const origin = ev.origin ?? ROOT_ORIGIN
      if (origin.kind !== "root" || ev.turn_id == null) break
      const idx = findOpenAssistantSegment(blocks, turnId, ev.message_id, origin)
      const b = blocks[idx]
      if (b?.kind === "assistant" && b.thinking && !b.thinkingComplete) blocks = replaceAt(blocks, idx, { ...b, thinkingComplete: true })
      break
    }
    case "assistant_message_completed": {
      const origin = ev.origin ?? ROOT_ORIGIN
      if (origin.kind !== "root") break
      const messageId = ev.turn_id == null ? continuationMessageId(blocks, turnId, ev.message_id) : ev.message_id
      let indices = assistantSegmentIndices(blocks, turnId, messageId, origin)
      if (indices.length === 0) {
        const segment = nextAssistantSegment(blocks, messageId, origin)
        blocks = [...blocks, { kind: "assistant", id: `${messageId}#${segment}`, turnId, at, seq: ev.seq, origin, messageId, segment, text: ev.text, thinking: ev.thinking ?? "", complete: true }]
      } else {
        const lastIsTail = onlyHiddenAfter(blocks, indices.at(-1)!)
        const streamedText = indices.map((index) => {
          const block = blocks[index]
          return block?.kind === "assistant" ? block.text : ""
        }).join("")
        const streamedThinking = indices.map((index) => {
          const block = blocks[index]
          return block?.kind === "assistant" ? block.thinking : ""
        }).join("")
        const trailingText = !lastIsTail && ev.text.startsWith(streamedText) ? ev.text.slice(streamedText.length) : ""
        const trailingThinking = !lastIsTail && ev.thinking?.startsWith(streamedThinking) ? ev.thinking.slice(streamedThinking.length) : ""
        if (trailingText || trailingThinking) {
          const segment = nextAssistantSegment(blocks, messageId, origin)
          blocks = [...blocks, { kind: "assistant", id: `${messageId}#${segment}`, turnId, at, seq: ev.seq, origin, messageId, segment, text: trailingText, thinking: trailingThinking, complete: true }]
          indices = [...indices, blocks.length - 1]
        }
        blocks = reconcileAssistantField(blocks, indices, ev.text, "text")
        if (ev.thinking != null) blocks = reconcileAssistantField(blocks, indices, ev.thinking, "thinking")
        blocks = blocks.map((block, index) =>
          indices.includes(index) && block.kind === "assistant" ? { ...block, complete: true } : block,
        )
      }
      break
    }
    case "assistant_message_blocks_recovered": {
      if (!ev.turn_id) break
      const recoveredIds = new Set(ev.blocks.map(block => block.message_id))
      blocks = blocks.filter(block => !(block.kind === "assistant" && block.turnId === turnId && block.origin.kind === "root" &&
        (block.messageId === ev.message_id || recoveredIds.has(block.messageId))))
      for (const recovered of ev.blocks) {
        const index = blocks.findIndex(block => block.turnId === turnId && (
          block.kind === "tool" && block.origin.kind === "root" && block.call.id === recovered.before_tool_call_id ||
          block.kind === "turn_end" && recovered.before_tool_call_id === null))
        if (index < 0) continue // The original turn may be outside the loaded page.
        const block: Block = { kind: "assistant", id: `${recovered.message_id}#0`, messageId: recovered.message_id,
          segment: 0, turnId, seq: recovered.seq, at: recovered.at, origin: { kind: "root" },
          text: recovered.text, thinking: recovered.thinking ?? "", thinkingComplete: true, complete: true }
        blocks = [...blocks.slice(0, index), block, ...blocks.slice(index)]
      }
      blocks = blocks.map((block, index) =>
        block.kind === "turn_end" && block.turnId === turnId &&
          !blocks.slice(index + 1).some((later) => later.kind === "turn_end" && later.turnId === turnId)
          ? { ...block, terminalMessageId: ev.terminal_message_id }
          : block,
      )
      break
    }
    case "tool_call_started":
      blocks = [
        ...blocks,
        { kind: "tool", id: `tool:${ev.call.id}`, turnId, at, seq: ev.seq, origin: ev.origin ?? ROOT_ORIGIN, call: ev.call, stream: "", output: null, isError: false, complete: false },
      ]
      break
    case "tool_call_output_delta": {
      const idx = findLast(blocks, `tool:${ev.tool_call_id}`)
      const b = blocks[idx]
      // Once the exact stream is deferred, individual replay/live suffixes
      // would be incomplete. Keep the marker and recover the whole sequence.
      if (b && b.kind === "tool" && !b.streamOmitted) blocks = replaceAt(blocks, idx, { ...b, stream: b.stream + ev.delta })
      break
    }
    case "visual_answered": {
      const idx = blocks.findIndex(block => block.kind === "visual" && block.id === ev.visual_id)
      const b = blocks[idx]
      if (b && b.kind === "visual") blocks = replaceAt(blocks, idx, { ...b, answer: { status: ev.status, answer: ev.answer ?? null, label: ev.label ?? null, at } })
      // A typed reply is the reader's own message in the turn.
      if (ev.message_id && ev.message && !blocks.some((block) => block.kind === "user" && block.id === ev.message_id)) blocks = [...blocks, { kind: "user", id: ev.message_id, turnId, at, seq: ev.seq, message: ev.message }]
      break
    }
    case "browser_open_requested": {
      // A page a background command opens after the turn settled belongs to the latest turn, as the daemon projects it.
      const owner = ev.turn_id ?? latestTurnId(blocks)
      if (owner && !blocks.some(block => block.kind === "browser_open" && block.id === ev.request.id)) blocks = [...blocks, { kind: "browser_open", id: ev.request.id, turnId: owner, at, seq: ev.seq, request: ev.request, resolution: null }]
      break
    }
    case "browser_open_resolved": {
      const idx = blocks.findIndex(block => block.kind === "browser_open" && block.id === ev.request_id)
      const b = blocks[idx]
      if (b && b.kind === "browser_open" && !b.resolution) blocks = replaceAt(blocks, idx, { ...b, resolution: ev.resolution })
      break
    }
    case "html_published": {
      if (ev.turn_id && !blocks.some(block => block.kind === "visual" && block.id === ev.visual.id)) blocks = [...blocks, { kind: "visual", id: ev.visual.id, turnId: ev.turn_id, at, seq: ev.seq, visual: ev.visual }]
      break
    }
    case "mcp_app_attached": {
      const idx = findLast(blocks, `tool:${ev.tool_call_id}`)
      const b = blocks[idx]
      if (b && b.kind === "tool") blocks = replaceAt(blocks, idx, { ...b, mcpApp: ev.app })
      break
    }
    case "tool_call_completed": {
      const idx = findLast(blocks, `tool:${ev.tool_call_id}`)
      const b = blocks[idx]
      // Final output owns exact duplicate text. Keep distinct/fallback streams,
      // including transport-only agent/task receipts used by activity views.
      if (b && b.kind === "tool") blocks = replaceAt(blocks, idx, {
        ...b,
        // An omitted canonical result cannot establish stream equivalence.
        // Preserve distinct output and agent receipts until exact hydration.
        stream: !ev.output_omitted && ev.output === b.stream && !/^\s*(?:agent|task)[_ ]?id\s*:/i.test(b.stream) ? "" : b.stream,
        streamRecoverable: ev.stream_recoverable ?? b.streamRecoverable,
        output: ev.output_omitted ? null : ev.output,
        outputOmitted: ev.output_omitted ?? false,
        isError: ev.is_error,
        // A later real result replaces an earlier unknown mark.
        resultUnknown: ev.result_unknown ?? false,
        complete: true,
      })
      break
    }
    case "runtime_task_started":
    case "runtime_task_updated":
    case "runtime_task_completed": {
      const idx = findLast(blocks, `task:${ev.task.id}`)
      const current = blocks[idx]
      const startedSeq = current?.kind === "runtime_task"
        ? current.task.started_seq || current.seq
        : ev.task.started_seq || ev.seq
      const task = { ...ev.task, started_seq: startedSeq, updated_seq: ev.seq }
      if (current?.kind === "runtime_task") {
        if (isActiveRuntimeStatus(current.task.status) || !isActiveRuntimeStatus(task.status) || ev.kind === "runtime_task_started") {
          blocks = replaceAt(blocks, idx, { ...current, task })
        }
      } else {
        blocks = [...blocks, { kind: "runtime_task", id: `task:${task.id}`, turnId: task.origin_turn_id || turnId, at: task.started_at || at, seq: startedSeq, task }]
      }
      break
    }
    case "user_input_requested":
    case "approval_requested":
      if (!pending.some((a) => a.id === ev.approval.id)) pending = [...pending, ev.approval]
      blocks = [...blocks, { kind: "approval", id: `approval:${ev.approval.id}`, turnId, at, seq: ev.seq, approval: ev.approval, decision: null }]
      break
    case "approval_auto_allowed":
      blocks = [...blocks, { kind: "approval", id: `approval:${ev.approval.id}`, turnId, at, seq: ev.seq, approval: ev.approval, decision: { decision: "allow_once" }, auto: true }]
      break
    case "approval_resolved": {
      pending = pending.filter((a) => a.id !== ev.approval_id)
      const idx = findLast(blocks, `approval:${ev.approval_id}`)
      const b = blocks[idx]
      if (b && b.kind === "approval") blocks = replaceAt(blocks, idx, { ...b, decision: ev.decision, ...(ev.answered_by ? { answeredBy: ev.answered_by } : {}) })
      break
    }
    case "turn_completed": {
      // Each response segment settles once: a repeated settlement replaces
      // its ending, while a late report's segment earns its own.
      blocks = settleSegment(finishTurn(blocks, turnId), {
        kind: "turn_end",
        id: `end:${turnId}:${ev.seq}`,
        turnId,
        at,
        seq: ev.seq,
        stopReason: ev.stop_reason,
        usage: ev.usage,
        costUsd: ev.cost_usd,
        durationMs: ev.duration_ms,
        terminalMessageId: ev.terminal_message_id ?? null,
        error: null,
      })
      const idleAt = findIdleCompaction(blocks, turnId)
      const idleBlock = idleAt >= 0 ? blocks[idleAt] as IdleCompactionBlock : null
      blocks = finishIdleCompaction(blocks, turnId, at, ev.stop_reason !== "completed")
      if (idleBlock && !idleBlock.finishedAt && ev.stop_reason === "completed")
        return { ...state, blocks, ...afterCompaction(state, idleBlock.contextAfter), lastSeq: ev.seq }
      break
    }
    case "turn_failed":
      // The latest error is the one that shows for its segment.
      blocks = settleSegment(finishTurn(blocks, turnId), {
        kind: "turn_end",
        id: `end:${turnId}:${ev.seq}`,
        turnId,
        at,
        seq: ev.seq,
        stopReason: "error",
        // What the attempt reported, when it reported any; a failure
        // with nothing reported (or from an older daemon) stays zero.
        usage: ev.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
        costUsd: ev.cost_usd ?? null,
        durationMs: failedTurnDuration(blocks, turnId, at),
        terminalMessageId: null,
        error: ev.error,
        ...(ev.problem ? { problem: ev.problem } : {}),
        ...(ev.usage || ev.cost_usd != null ? { partial: true } : {}),
      })
      blocks = finishIdleCompaction(blocks, turnId, at, true)
      break
    case "subagent_message_updated": {
      const records = state.subagentMessages ?? []
      const index = records.findIndex((record) => record.id === ev.message.id)
      const subagentMessages = (index < 0 ? [...records, ev.message] : replaceAt(records, index, ev.message)).slice(-100)
      return { ...state, subagentMessages, lastSeq: ev.seq }
    }
    case "provider_commands_updated":
      return { ...state, providerCommands: ev.commands, lastSeq: ev.seq }
    case "session_transitioned":
      // No text: an account switch whose accounts share the conversation; its "Switched to" line stands alone.
      if (!ev.text) return { ...state, providerUsage: undefined, contextMeter: undefined, providerCommands: [], lastSeq: ev.seq }
      // A harness switch's record carries its handoff summary and the facts
      // Koko carried, expandable on the row: visible, not hidden prompt text.
      const data = ev.handoff_summary ? { kind: "harness_switch", from: ev.from, to: ev.to, summary: ev.handoff_summary, source: ev.handoff_source ?? null, facts: ev.carried_facts ?? null } : undefined
      return { ...state, providerUsage: undefined, contextMeter: undefined, providerCommands: [], blocks: [...blocks, { kind: "notice", id: `notice:${ev.seq}`, turnId: ev.turn_id ?? latestConversationTurnId(blocks), at, seq: ev.seq, level: "info", text: ev.text, ...(data ? { data } : {}) }], lastSeq: ev.seq }
    case "provider_usage_updated": {
      const after = ev.usage.context?.used_tokens
      const idle = after === undefined ? -1 : findIdleCompaction(blocks, turnId)
      const next = idle < 0 ? blocks : replaceAt(blocks, idle, { ...(blocks[idle] as IdleCompactionBlock), contextAfter: after ?? null })
      return { ...state, blocks: next, providerUsage: mergeProviderUsage(state.providerUsage, ev.usage), contextMeter: ev.usage.context ? undefined : state.contextMeter, lastSeq: ev.seq }
    }
    case "idle_compaction_started":
      // The notice stands for the turn: its `/compact` message is Koko's, not the user's.
      blocks = [
        ...blocks.filter((block) => !(block.kind === "user" && block.turnId === turnId)),
        idleCompactionBlock(turnId, at, ev.seq, ev.context_tokens, ev.cache_expires_at, ev.cache_ttl_seconds ?? null),
      ]
      break
    case "background_compaction_switched":
      blocks = appendNotice(
        blocks,
        noticeBlock(turnId, at, ev.seq, "info", backgroundCompactionText(ev.context_tokens_before, ev.context_tokens_after), {
          kind: "background_compaction",
          context_tokens: ev.context_tokens_before,
          context_after: ev.context_tokens_after ?? null,
          tail_turns: ev.tail_turns,
          cost_usd: ev.cost_usd ?? null,
        }, null),
      )
      return { ...state, blocks, ...afterCompaction(state, ev.context_tokens_after ?? null), lastSeq: ev.seq }
    case "background_compaction_discarded": {
      // Recorded between turns: it belongs to the latest one.
      const owner = turnId || latestTurnId(blocks)
      if (owner) {
        blocks = appendNotice(
          blocks,
          noticeBlock(owner, at, ev.seq, "info", backgroundCompactionDiscardedText(ev.reason), {
            kind: "background_compaction_discarded",
            reason: ev.reason,
            context_tokens: ev.context_tokens_before,
            cost_usd: ev.cost_usd ?? null,
          }, null),
        )
      }
      break
    }
    case "session_imported":
      blocks = [...blocks, { kind: "notice", id: `notice:${ev.seq}`, turnId, at, seq: ev.seq, level: "info", text: "Session resumed. Earlier messages are shown above." }]
      break
    case "provider_notice": {
      // A recovered stream clears its reconnect warning: no leftover row.
      if (noticeKind(ev.data) === "stream_reconnect_cleared") {
        blocks = blocks.filter((block) => !(block.kind === "notice" && noticeKind(block.data) === "stream_reconnect"))
        break
      }
      const idle = ev.level === "info" ? findIdleCompaction(blocks, turnId) : -1
      if (idle >= 0) {
        // The harness's own compaction notices fold into the idle compaction's row.
        const after = postTokens(ev.data)
        if (after !== null) blocks = replaceAt(blocks, idle, { ...(blocks[idle] as IdleCompactionBlock), contextAfter: after })
        break
      }
      blocks = appendNotice(blocks, noticeBlock(turnId, at, ev.seq, ev.level, ev.text, ev.data, ev.problem))
      const compacted = ev.level === "info" ? harnessCompaction(ev.text, ev.data) : null
      if (compacted?.state === "done") return { ...state, blocks, ...afterCompaction(state, compacted.after), lastSeq: ev.seq }
      break
    }
    case "checkpoint_updated": {
      const i = checkpoints.findIndex((c) => c.turn_id === ev.checkpoint.turn_id)
      checkpoints = i === -1 ? [...checkpoints, ev.checkpoint] : replaceAt(checkpoints, i, ev.checkpoint)
      break
    }
    case "workspace_reverted":
      blocks = [...blocks, { kind: "reverted", id: `revert:${ev.seq}`, turnId, at, seq: ev.seq, commit: ev.commit, filesRestored: ev.files_restored ?? true, conversation: ev.conversation ?? "forked", removedTurnIds: ev.removed_turn_ids }]
      break
    case "outside_repo_changed": {
      // Recorded after the turn ends; it belongs to that turn.
      const owner = turnId || latestTurnId(blocks)
      if (owner) blocks = [...blocks, { kind: "outside_repo_changed", id: `outside:${ev.seq}`, turnId: owner, at, seq: ev.seq, repos: ev.repos }]
      break
    }
    case "outside_edits_detected": {
      // Recorded after the turn ends; it belongs to that turn.
      const owner = turnId || latestTurnId(blocks)
      if (owner && !blocks.some((block) => block.id === `outside-edits:${ev.seq}`))
        blocks = [...blocks, { kind: "outside_edits_detected", id: `outside-edits:${ev.seq}`, turnId: owner, at, seq: ev.seq, edits: ev.edits }]
      break
    }
    case "pull_request_linked": {
      // Recorded after the turn ends; the card belongs to that turn. One card per pull request per turn.
      const owner = turnId || latestTurnId(blocks)
      const id = owner ? pullRequestBlockId(owner, ev.link) : ""
      if (owner && !blocks.some((block) => block.id === id)) blocks = [...blocks, { kind: "pull_request", id, turnId: owner, at, seq: ev.seq, link: ev.link }]
      break
    }
    case "session_cleared": {
      // A line after the turn it followed. The fresh session starts with an empty context meter and no
      // commands until it reports its own; plan limits are the account's and stay.
      const owner = turnId || latestConversationTurnId(blocks)
      if (owner && !blocks.some((block) => block.id === `cleared:${ev.seq}`)) blocks = [...blocks, { kind: "session_cleared", id: `cleared:${ev.seq}`, turnId: owner, at, seq: ev.seq }]
      return { ...state, providerUsage: withoutContext(state.providerUsage), contextMeter: "cleared", blocks, lastSeq: ev.seq }
    }
    case "turn_settings_changed": {
      const owner = turnId || latestConversationTurnId(blocks)
      if (owner && !blocks.some((block) => block.id === `settings:${ev.seq}`)) blocks = [...blocks, { kind: "settings_changed", id: `settings:${ev.seq}`, turnId: owner, at, seq: ev.seq, change: settingsChangeOf(ev) }]
      break
    }
    case "thread_forked": {
      // The boundary after the copied turn it names.
      const owner = ev.source_turn_id
      if (!blocks.some((block) => block.id === `forked:${ev.seq}`)) {
        blocks = [
          ...blocks,
          {
            kind: "forked",
            id: `forked:${ev.seq}`,
            turnId: owner,
            at,
            seq: ev.seq,
            sourceThreadId: ev.source_thread_id,
            sourceTurnId: ev.source_turn_id,
            sourceTitle: ev.source_title,
            conversation: ev.conversation,
            environment: ev.environment,
          },
        ]
      }
      break
    }
    case "turn_context_changed": {
      const owner = turnId || latestConversationTurnId(blocks)
      if (owner && !blocks.some((block) => block.id === `context:${ev.seq}`)) blocks = [...blocks, contextChangedBlock(owner, at, ev.seq, ev)]
      break
    }
    case "send_agent_update_wait_ended": {
      // The pending bubble carries the wait (`pendingSends.ts`); a finished update is also a line after the turn
      // it followed, as the daemon's replay shows it (`agent_updated`).
      const owner = ev.outcome === "succeeded" ? turnId || latestConversationTurnId(blocks) : null
      const id = `agent-updated:${ev.seq}`
      if (owner && !blocks.some((block) => block.id === id)) blocks = [...blocks, { kind: "agent_updated", id, turnId: owner, at, seq: ev.seq, provider: ev.provider }]
      break
    }
    case "send_waiting_for_agent_update":
      // The pending bubble carries this state (`pendingSends.ts`); it is never a transcript row.
      break
    case "provider_session_bound":
      break
    case "history_imported":
      if (!blocks.some((block) => block.id === `history:${ev.seq}`)) {
        blocks = [...blocks, {
          kind: "history", id: `history:${ev.seq}`, turnId, at, seq: ev.seq, fromMachine: ev.from_machine, fromMachineName: ev.from_machine_name,
          fromThread: ev.from_thread, fromTitle: ev.from_title, items: ev.items, omitted: ev.omitted ?? 0,
        }]
      }
      break
    case "context_rotation_started": {
      const id = `rotation:${ev.rotation_id}`
      if (!blocks.some((block) => block.id === id)) {
        blocks = [...blocks, {
          kind: "rotation", id, turnId: turnId || latestConversationTurnId(blocks), at, seq: ev.seq, rotationId: ev.rotation_id, reason: ev.reason,
          pending: true, usedTokens: ev.used_tokens, windowTokens: ev.window_tokens ?? null, handoff: null, handoffStatus: null, edited: false, carried: null, from: null, to: null,
        }]
      }
      break
    }
    case "context_rotated": {
      // Settles the pending row in place. The fresh session starts with an empty
      // context meter; plan limits are the account's and stay. A failed refresh
      // kept the old session, and its meter.
      const id = `rotation:${ev.rotation_id}`
      const settled = { pending: false, reason: ev.reason, handoff: ev.handoff ?? null, handoffStatus: ev.handoff_status, carried: ev.carried, from: ev.from, to: ev.to }
      const index = blocks.findIndex((block) => block.id === id)
      if (index >= 0) {
        const block = blocks[index]
        if (block.kind === "rotation") blocks = replaceAt(blocks, index, { ...block, ...settled })
      } else {
        blocks = [...blocks, { kind: "rotation", id, turnId: turnId || latestConversationTurnId(blocks), at, seq: ev.seq, rotationId: ev.rotation_id, usedTokens: 0, windowTokens: null, edited: false, ...settled }]
      }
      const providerUsage = ev.session_kept ? state.providerUsage : withoutContext(state.providerUsage)
      return { ...state, providerUsage, contextMeter: ev.session_kept ? state.contextMeter : "cleared", blocks, lastSeq: ev.seq }
    }
    case "handoff_edited": {
      const index = blocks.findIndex((block) => block.id === `rotation:${ev.rotation_id}`)
      const block = index >= 0 ? blocks[index] : undefined
      if (block?.kind === "rotation") blocks = replaceAt(blocks, index, { ...block, handoff: ev.text, edited: true })
      break
    }
    case "account_switched":
      blocks = appendAccountNotice(blocks, noticeBlock(turnId || latestConversationTurnId(blocks), at, ev.seq, "info", ev.text, { kind: ev.kind, from: { ...ev.from }, to: { ...ev.to }, reason: ev.reason }, undefined))
      break
    case "account_wait":
      blocks = appendAccountNotice(blocks, noticeBlock(turnId || latestConversationTurnId(blocks), at, ev.seq, "info", ev.text, { kind: ev.kind, until: ev.until, account: ev.account ? { ...ev.account } : null }, undefined))
      break
    case "account_wait_ended":
      blocks = appendAccountNotice(blocks, noticeBlock(turnId || latestConversationTurnId(blocks), at, ev.seq, "info", ev.text, { kind: ev.kind, account: ev.account ? { ...ev.account } : null, cancelled: ev.cancelled }, undefined))
      break
    case "provider_session_released": {
      // Only the releases that can surprise: idle and update releases are the
      // expected end of a quiet thread, and would add a row every cycle.
      const text = releaseNoticeText(ev.reason)
      if (text) blocks = [...blocks, { kind: "notice", id: `notice:${ev.seq}`, turnId, at, seq: ev.seq, level: "info", text }]
      break
    }
    default:
      break
  }
  // Replacing text in an open segment cannot change rewind markers or turn
  // order. A new segment, history page or rewind gets a fresh scan.
  if (removed && (ev.kind === "assistant_text_delta" || ev.kind === "assistant_thinking_delta") && blocks.length === state.blocks.length) {
    removedByHistory.set(blocks, removed)
  }
  return { subagentMessages: state.subagentMessages, notes, pins, goal, pendingQuestions, providerCommands: state.providerCommands, providerUsage: state.providerUsage, contextMeter: state.contextMeter, thread, blocks, pendingApprovals: pending, checkpoints, lastSeq: ev.seq, loaded: state.loaded, nextBeforeSeq: state.nextBeforeSeq, loadingEarlier: state.loadingEarlier }
}

/** A model or effort change between turns: what it was and what it is now (absent: the harness default). */
export interface SettingsChange {
  provider: import("./types.ts").ProviderInstance
  model: string | null
  effort: string | null
  previousModel: string | null
  previousEffort: string | null
}

function settingsChangeOf(source: { provider: import("./types.ts").ProviderInstance; model?: string | null; effort?: string | null; previous_model?: string | null; previous_effort?: string | null }): SettingsChange {
  return { provider: source.provider, model: source.model ?? null, effort: source.effort ?? null, previousModel: source.previous_model ?? null, previousEffort: source.previous_effort ?? null }
}

/** A change as the event line shows it: "Effort: Medium → High". `before` is null when nothing was recorded before. */
export interface ChangeParts {
  label?: string
  before: string | null
  after: string
}

export const changeText = (parts: ChangeParts): string =>
  `${parts.label ? `${parts.label}: ` : ""}${parts.before ? `${parts.before} → ` : ""}${parts.after}`

/**
 * Before and after of a settings change: "Sonnet 5.5 → Opus 5.5" when only the model changed, "Sonnet 5.5 · Medium →
 * Opus 5.5 · High" when both did, "Effort: Medium → High" when only the effort did. `modelName` and `effortName` turn
 * ids into the words the client's pickers use.
 */
export function settingsChangeParts(change: SettingsChange, modelName: (model: string) => string, effortName: (effort: string) => string): ChangeParts {
  const model = (id: string | null) => (id ? modelName(id) : "Default model")
  const effort = (id: string | null) => (id ? effortName(id) : "Default")
  if (change.model === change.previousModel) return { label: "Effort", before: effort(change.previousEffort), after: effort(change.effort) }
  if (change.effort === change.previousEffort) return { before: model(change.previousModel), after: model(change.model) }
  return { before: `${model(change.previousModel)} · ${effort(change.previousEffort)}`, after: `${model(change.model)} · ${effort(change.effort)}` }
}

/** The settings change as one line of text (`settingsChangeParts`). */
export function settingsChangeText(change: SettingsChange, modelName: (model: string) => string, effortName: (effort: string) => string): string {
  return changeText(settingsChangeParts(change, modelName, effortName))
}

function contextChangedBlock(
  turnId: TurnId,
  at: string,
  seq: number,
  e: { permission_mode?: PermissionMode | null; previous_permission_mode?: PermissionMode | null; branch?: string | null; previous_branch?: string | null },
): Extract<Block, { kind: "context_changed" }> {
  return {
    kind: "context_changed", id: `context:${seq}`, turnId, at, seq,
    permissionMode: e.permission_mode ?? null, previousPermissionMode: e.previous_permission_mode ?? null,
    branch: e.branch ?? null, previousBranch: e.previous_branch ?? null,
  }
}

/** The picker's words for a permission mode. */
export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  supervised: "Ask before acting",
  "accept-edits": "Allow edits",
  auto: "Automatic",
  "full-access": "Full access",
}

/** "Ask before acting → Full access" for a permission change; null when the mode did not change. */
export function permissionChangeParts(block: Extract<Block, { kind: "context_changed" }>): ChangeParts | null {
  if (!block.permissionMode) return null
  const after = PERMISSION_MODE_LABELS[block.permissionMode] ?? block.permissionMode
  const before = block.previousPermissionMode ? PERMISSION_MODE_LABELS[block.previousPermissionMode] ?? block.previousPermissionMode : null
  return { before, after }
}

export function permissionChangeText(block: Extract<Block, { kind: "context_changed" }>): string | null {
  const parts = permissionChangeParts(block)
  return parts ? changeText(parts) : null
}

/** "Now on feat/login" for a branch change; null when the branch did not change. */
export function branchChangeText(block: Extract<Block, { kind: "context_changed" }>): string | null {
  return block.branch ? `Now on ${block.branch}` : null
}

type NoticeBlock = Extract<Block, { kind: "notice" }>

function noticeBlock(turnId: TurnId, at: string, seq: number, level: NoticeLevel, text: string, data: JsonValue | null | undefined, problem: Problem | null | undefined): NoticeBlock {
  const hook = hookWarningOf(data)
  return {
    kind: "notice", id: `notice:${seq}`, turnId, at, seq, level,
    text: hook ? hookWarningTitle(1) : retryNoticeText(text, data),
    ...(data ? { data } : {}), ...(problem ? { problem } : {}), ...(hook ? { hooks: [hook] } : {}),
  }
}

// Codex can report capacity as a stream disconnect. Never display raw provider details here.
function retryNoticeText(text: string, data: unknown): string {
  const match = /^Reconnecting\.\.\. (\d+\/\d+)(?: \(retrying\))?$/.exec(text)
  if (!match || !data || typeof data !== "object" || !("willRetry" in data) || data.willRetry !== true || !("error" in data)) return text
  const error = data.error
  if (!error || typeof error !== "object") return text
  if ("additionalDetails" in error && typeof error.additionalDetails === "string" && error.additionalDetails.startsWith("Selected model is at capacity.")) {
    return `Selected model is at capacity. Retrying (${match[1]})`
  }
  if ("codexErrorInfo" in error && error.codexErrorInfo === "serverOverloaded") return `Provider is overloaded. Retrying (${match[1]})`
  return text
}

/** How far back a hook warning looks for the row of the same call. */
const HOOK_ROW_SCAN = 24

/** Add a notice, folding a hook warning into the row before it: the same turn, and either the same call or nothing but that row
 * since. Claude Code sends one warning per hook, so eight failing hooks are one row of eight, not eight rows. */
function appendNotice(blocks: Block[], block: NoticeBlock): Block[] {
  const compaction = foldCompaction(blocks, block)
  if (compaction) return compaction
  // Retry and reconnect repeats merge into the row before them under their
  // stable identity, showing the latest attempt; a changed reason is new.
  const identity = retryIdentity(block.data)
  const last = blocks[blocks.length - 1]
  if (identity && last?.kind === "notice" && last.turnId === block.turnId && retryIdentity(last.data) === identity) {
    return replaceAt(blocks, blocks.length - 1, { ...last, level: block.level, text: block.text, at: block.at, data: block.data })
  }
  const hook = block.hooks?.length === 1 ? block.hooks[0]! : null
  const target = hook ? findHookRow(blocks, block.turnId, hook.toolUseId) : -1
  if (target < 0) return [...blocks, block]
  const row = blocks[target] as NoticeBlock
  const hooks = [...(row.hooks ?? []), hook!]
  return replaceAt(blocks, target, { ...row, hooks, text: hookWarningTitle(hooks.length) })
}

/** How far back a finished compaction looks for the row of its start. */
const COMPACTION_ROW_SCAN = 24

/** The open "Compacting context…" row of `turnId`: the latest compaction row of the turn, if it has not finished. */
function findRunningCompaction(blocks: readonly Block[], turnId: TurnId): number {
  for (let i = blocks.length - 1; i >= 0 && blocks.length - i <= COMPACTION_ROW_SCAN; i--) {
    const block = blocks[i]!
    if (block.turnId !== turnId) return -1
    if (block.kind !== "notice") continue
    const compaction = harnessCompaction(block.text, block.data)
    if (compaction) return compaction.state === "running" ? i : -1
  }
  return -1
}

/** A harness compaction is one row: its finish replaces its start in place (keeping the row's identity, so the row
 * settles rather than a second one appearing), and a repeated start is dropped. `null` for any other notice. */
function foldCompaction(blocks: Block[], block: NoticeBlock): Block[] | null {
  const compaction = harnessCompaction(block.text, block.data)
  if (!compaction) return null
  const open = findRunningCompaction(blocks, block.turnId)
  if (open < 0) return [...blocks, block]
  if (compaction.state === "running") return blocks
  const start = blocks[open] as NoticeBlock
  const started = harnessCompaction(start.text, start.data)
  const done = (jsonObject(block.data) ?? {}) as Record<string, JsonValue>
  const data: Record<string, JsonValue> = {
    ...done,
    compaction_started_at: start.at,
    ...(done.trigger === undefined && started?.trigger ? { trigger: started.trigger } : {}),
  }
  return replaceAt(blocks, open, { ...start, level: block.level, text: block.text, at: block.at, data })
}

/** `foldCompaction` over a list of rows, for a transcript read in one piece. */
export function foldCompactionNotices(blocks: readonly Block[]): Block[] {
  if (!blocks.some((block) => block.kind === "notice" && harnessCompaction(block.text, block.data))) return blocks as Block[]
  let out: Block[] = []
  for (const block of blocks) out = block.kind === "notice" ? foldCompaction(out, block) ?? [...out, block] : [...out, block]
  return out
}

/** `appendNotice` over a list of rows, for a transcript read in one piece. Blocks with no hook warning are returned as they are. */
export function foldHookNotices(blocks: readonly Block[]): Block[] {
  if (!blocks.some((block) => block.kind === "notice" && block.hooks)) return blocks as Block[]
  const out: Block[] = []
  for (const block of blocks) {
    const hook = block.kind === "notice" && block.hooks?.length === 1 ? block.hooks[0]! : null
    const target = hook ? findHookRow(out, block.turnId, hook.toolUseId) : -1
    if (target < 0) out.push(block)
    else {
      const row = out[target] as NoticeBlock
      const hooks = [...(row.hooks ?? []), hook!]
      out[target] = { ...row, hooks, text: hookWarningTitle(hooks.length) }
    }
  }
  return out
}

function noticeKind(data: JsonValue | null | undefined): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const kind = (data as Record<string, JsonValue>).kind
  return typeof kind === "string" ? kind : null
}

/** The stable identity a retry or reconnect warning merges under, when it carries one. */
function retryIdentity(data: JsonValue | null | undefined): string | null {
  const kind = noticeKind(data)
  if (kind !== "provider_retry" && kind !== "stream_reconnect") return null
  const key = (data as Record<string, JsonValue>).key
  return typeof key === "string" ? `${kind}:${key}` : null
}

/** Drop a turn's provider retry rows once the retry has landed. */
function clearRetryNotices(blocks: Block[], turnId: TurnId): Block[] {
  if (!blocks.some((block) => block.kind === "notice" && block.turnId === turnId && noticeKind(block.data) === "provider_retry")) return blocks
  return blocks.filter((block) => !(block.kind === "notice" && block.turnId === turnId && noticeKind(block.data) === "provider_retry"))
}

/** `appendNotice`'s retry merge over a list of rows, for a transcript read in
 * one piece (a page boundary can split repeats the projection merged).
 * A retry row followed by root output or a clean turn end in its turn
 * already recovered, so it drops instead of returning on reload; a row
 * whose turn failed stays beside the failure. */
export function foldRetryNotices(blocks: readonly Block[]): Block[] {
  if (!blocks.some((block) => block.kind === "notice" && (retryIdentity(block.data) || noticeKind(block.data) === "provider_retry"))) return blocks as Block[]
  const out: Block[] = []
  for (const block of blocks) {
    const identity = block.kind === "notice" ? retryIdentity(block.data) : null
    const last = out[out.length - 1]
    if (identity && block.kind === "notice" && last?.kind === "notice" && last.turnId === block.turnId && retryIdentity(last.data) === identity) {
      out[out.length - 1] = { ...last, level: block.level, text: block.text, at: block.at, data: block.data }
    } else out.push(block)
  }
  return out.filter((block, index) => {
    if (block.kind !== "notice" || noticeKind(block.data) !== "provider_retry") return true
    return !out.slice(index + 1).some((later) =>
      later.turnId === block.turnId &&
      (((later.kind === "assistant" || later.kind === "tool") && later.origin.kind === "root") ||
        (later.kind === "turn_end" && !later.error)),
    )
  })
}

function findHookRow(blocks: readonly Block[], turnId: TurnId, toolUseId: string | undefined): number {
  for (let i = blocks.length - 1; i >= 0 && blocks.length - i <= HOOK_ROW_SCAN; i--) {
    const block = blocks[i]!
    if (block.turnId !== turnId) return -1
    if (block.kind === "notice" && block.hooks) {
      return i === blocks.length - 1 || (toolUseId !== undefined && block.hooks.some((h) => h.toolUseId === toolUseId)) ? i : -1
    }
  }
  return -1
}

function releaseNoticeText(reason: SessionReleaseReason): string | null {
  switch (reason) {
    case "manual":
      return "Agent released. Your next message resumes the saved conversation."
    case "capacity":
      return "Agent process closed to stay under the warm limit. Your next message resumes it."
    case "power":
      return "Agent process closed to save battery. Your next message resumes it."
    default:
      return null
  }
}

function isAssistantEvent(ev: ThreadEvent): boolean {
  return ev.kind === "assistant_text_delta" || ev.kind === "assistant_thinking_delta" || ev.kind === "assistant_message_completed"
}

function latestTurnId(blocks: readonly Block[]): TurnId {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const turnId = blocks[index]?.turnId
    if (turnId) return turnId
  }
  return ""
}

export function latestConversationTurnId(blocks: readonly Block[]): TurnId {
  // Late background updates and historical corrections keep their old turn.
  // Between-turn notices belong to the last conversation start/settlement.
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (block?.turnId && (block.kind === "user" || block.kind === "turn_end")) return block.turnId
  }
  return latestTurnId(blocks)
}

/**
 * Some historical Claude continuation chunks were assigned a fresh id per
 * delta after the daemon had already cleared its active turn. While such a
 * continuation is open, keep using its first id so the completed message can
 * reconcile the streamed chunks instead of duplicating them.
 */
function continuationMessageId(blocks: readonly Block[], turnId: TurnId, incoming: string): string {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (block?.kind === "turn_end" && block.turnId === turnId) break
    if (block?.kind === "assistant" && block.turnId === turnId && !block.complete) return block.messageId
  }
  return incoming
}

/**
 * The open segment this message's next text continues: the last block that is
 * drawn, ignoring blocks hidden between text (`isHiddenBetweenText`). Anything
 * drawn after the segment closes it without changing its key.
 */
// Segment identity is scoped by turn: a message id reused by a later turn
// (a replacement reply after a rewind) is a different message and never
// continues or reconciles the earlier turn's segments.
function findOpenAssistantSegment(blocks: readonly Block[], turnId: TurnId, messageId: string, origin: EventOrigin): number {
  const hasTool = (id: string) => blocks.some((block) => block.kind === "tool" && block.call.id === id)
  const hasTask = (id: string) => blocks.some((block) => block.kind === "runtime_task" && block.task.id === id)
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!
    if (block.kind === "assistant") {
      return !block.complete && block.turnId === turnId && block.messageId === messageId && sameOrigin(block.origin, origin) ? index : -1
    }
    if (!isHiddenBetweenText(block, hasTool, hasTask)) return -1
  }
  return -1
}

/** Whether every block after `index` is hidden between text. */
function onlyHiddenAfter(blocks: readonly Block[], index: number): boolean {
  if (index === blocks.length - 1) return true
  const hasTool = (id: string) => blocks.some((block) => block.kind === "tool" && block.call.id === id)
  const hasTask = (id: string) => blocks.some((block) => block.kind === "runtime_task" && block.task.id === id)
  for (let later = index + 1; later < blocks.length; later++) {
    if (!isHiddenBetweenText(blocks[later]!, hasTool, hasTask)) return false
  }
  return true
}

/**
 * Whether the transcript draws nothing for this block between two pieces of one
 * message's text: it nests under the tool or task that owns it, or sits above
 * or beside the turn. Text that continues across such a block is one segment,
 * so a word or list item is never cut into two Markdown documents. The daemon
 * applies the same rule in `hidden_between_text` (`koko-store/src/projection.rs`).
 * Root tool calls, notices, approvals, images and messages are drawn in the
 * flow, so they still end the segment. Keep this in step with
 * `buildWorkHierarchy` and `groupTurns`, which decide where blocks are drawn.
 */
export function isHiddenBetweenText(
  block: Block,
  hasTool: (id: string) => boolean,
  hasTask: (id: string) => boolean,
): boolean {
  switch (block.kind) {
    case "tool":
      return block.origin.kind !== "root" || toolNestsUnderKnownTool(block, hasTool)
    case "runtime_task":
      return taskNestsUnderKnownParent(block.task, hasTool, hasTask)
    case "visual":
    case "browser_open":
    case "outside_repo_changed":
    case "outside_edits_detected":
    case "pull_request":
    case "pal_consultation":
      return true
    default:
      return false
  }
}

function toolNestsUnderKnownTool(block: ToolBlock, hasTool: (id: string) => boolean): boolean {
  const parentId = block.call.parent_id
  return !!parentId && parentId !== block.call.id && hasTool(parentId)
}

/** A task is drawn under the tool that launched it, or under its parent task. */
function taskNestsUnderKnownParent(task: RuntimeTask, hasTool: (id: string) => boolean, hasTask: (id: string) => boolean): boolean {
  if (task.tool_call_id && hasTool(task.tool_call_id)) return true
  return !!task.parent_id && task.parent_id !== task.id && hasTask(task.parent_id)
}

function nextAssistantSegment(blocks: readonly Block[], messageId: string, origin: EventOrigin): number {
  let max = -1
  for (const block of blocks) {
    if (block.kind === "assistant" && block.messageId === messageId && sameOrigin(block.origin, origin)) {
      max = Math.max(max, block.segment)
    }
  }
  return max + 1
}

function assistantSegmentIndices(blocks: readonly Block[], turnId: TurnId, messageId: string, origin: EventOrigin): number[] {
  return blocks.flatMap((block, index) =>
    block.kind === "assistant" && block.turnId === turnId && block.messageId === messageId && sameOrigin(block.origin, origin) ? [index] : [],
  )
}

function sameOrigin(left: EventOrigin, right: EventOrigin): boolean {
  return left.kind === right.kind &&
    (left.kind === "root" ||
      (right.kind === "agent" && left.task_id === right.task_id && left.provider_thread_id === right.provider_thread_id))
}

/** Scan segmented streamed text without materializing a joined string or a
 * code-point array. Exported for the allocation fixture. */
export function assistantCommonPrefix(
  pieces: readonly string[],
  canonical: string,
): { commonPrefix: number; streamedLength: number; equal: boolean } {
  let commonPrefix = 0
  let streamedLength = 0
  let matches = true
  let streamedNext = Number.NaN
  for (const piece of pieces) {
    streamedLength += piece.length
    if (!matches) continue
    for (let position = 0; position < piece.length; position++) {
      if (piece.charCodeAt(position) !== canonical.charCodeAt(commonPrefix)) {
        streamedNext = piece.charCodeAt(position)
        matches = false
        break
      }
      commonPrefix++
    }
  }
  if (matches && streamedLength === canonical.length)
    return { commonPrefix, streamedLength, equal: true }

  // A code-unit comparison can stop between a surrogate pair when two astral
  // characters share their high surrogate. Rewind to the code-point boundary
  // so slicing cannot leave an unpaired surrogate in the retained prefix.
  const previous = canonical.charCodeAt(commonPrefix - 1)
  if (
    commonPrefix > 0 && previous >= 0xd800 && previous <= 0xdbff &&
    (streamedNext >= 0xdc00 && streamedNext <= 0xdfff ||
      canonical.charCodeAt(commonPrefix) >= 0xdc00 && canonical.charCodeAt(commonPrefix) <= 0xdfff)
  ) commonPrefix--
  return { commonPrefix, streamedLength, equal: false }
}

function reconcileAssistantField(
  blocks: Block[],
  indices: readonly number[],
  canonical: string,
  field: "text" | "thinking",
): Block[] {
  const pieces = indices.map((index) => {
    const block = blocks[index]
    return block?.kind === "assistant" ? block[field] : ""
  })
  // Joining first and then expanding both strings with Array.from temporarily
  // retained three additional message-sized allocations during settlement.
  const { commonPrefix, streamedLength, equal } = assistantCommonPrefix(pieces, canonical)
  if (equal) return blocks

  let targetPosition = field === "thinking" ? 0 : indices.length - 1
  if (streamedLength > 0) {
    let consumed = 0
    const found = pieces.findIndex((piece) => {
      const contains = commonPrefix < consumed + piece.length
      consumed += piece.length
      return contains
    })
    if (found !== -1) targetPosition = found
  }
  let consumedBefore = 0
  for (let position = 0; position < targetPosition; position++) consumedBefore += pieces[position]!.length
  const keep = Math.min(Math.max(0, commonPrefix - consumedBefore), pieces[targetPosition]?.length ?? 0)
  const replacement = `${pieces[targetPosition]?.slice(0, keep) ?? ""}${canonical.slice(commonPrefix)}`

  const next = blocks.slice()
  indices.forEach((index, position) => {
    const block = next[index]
    if (block?.kind !== "assistant") return
    const value = position < targetPosition ? pieces[position]! : position === targetPosition ? replacement : ""
    next[index] = { ...block, [field]: value }
  })
  return next
}

function isActiveRuntimeStatus(status: RuntimeTask["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting" || status === "stopping"
}

function idleCompactionBlock(turnId: TurnId, at: string, seq: number, contextTokens: number, cacheExpiresAt: string, cacheTtlSeconds: number | null): IdleCompactionBlock {
  return { kind: "idle_compaction", id: `idle-compaction:${turnId}`, turnId, at, seq, contextTokens, contextAfter: null, cacheExpiresAt, cacheTtlSeconds, finishedAt: null, failed: false }
}

/** The daemon's idle-compaction notice entry (`data.kind == "idle_compaction"`). */
function jsonObject(data: JsonValue | null | undefined): Record<string, JsonValue | undefined> | null {
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, JsonValue | undefined>) : null
}

function idleCompactionData(value: JsonValue | null | undefined): { contextTokens: number; cacheExpiresAt: string; cacheTtlSeconds: number | null } | null {
  const data = jsonObject(value)
  if (!data || data.kind !== "idle_compaction") return null
  const { context_tokens: contextTokens, cache_expires_at: cacheExpiresAt, cache_ttl_seconds: ttl } = data
  if (typeof contextTokens !== "number" || typeof cacheExpiresAt !== "string") return null
  return { contextTokens, cacheExpiresAt, cacheTtlSeconds: typeof ttl === "number" ? ttl : null }
}

/** The context size a harness's compaction notice reports (Claude's `post_tokens`). */
function postTokens(value: JsonValue | null | undefined): number | null {
  const after = jsonObject(value)?.post_tokens
  return typeof after === "number" ? after : null
}

function findIdleCompaction(blocks: Block[], turnId: TurnId): number {
  if (!turnId) return -1
  // From the end back to the latest turn start: an idle compaction's turn has no user row.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.kind === "idle_compaction" && block.turnId === turnId) return i
    if (block.kind === "user") return -1
  }
  return -1
}

function finishIdleCompaction(blocks: Block[], turnId: TurnId, at: string, failed: boolean): Block[] {
  const idle = findIdleCompaction(blocks, turnId)
  return idle < 0 ? blocks : replaceAt(blocks, idle, { ...(blocks[idle] as IdleCompactionBlock), finishedAt: at, failed })
}

/** A hydrated transcript holds the idle compaction's turn as stored: fold its
 * `/compact` message and the harness's compaction notices into the notice row,
 * and settle it from the turn's end. */
export function settleIdleCompactions(blocks: Block[]): Block[] {
  const idle = new Map<TurnId, IdleCompactionBlock>()
  for (const block of blocks) if (block.kind === "idle_compaction") idle.set(block.turnId, block)
  if (idle.size === 0) return blocks
  const settled = new Map(idle)
  for (const block of blocks) {
    const row = settled.get(block.turnId)
    if (!row) continue
    if (block.kind === "notice" && block.level === "info") {
      const after = postTokens(block.data)
      if (after !== null) settled.set(block.turnId, { ...row, contextAfter: after })
    } else if (block.kind === "turn_end") {
      settled.set(block.turnId, { ...row, finishedAt: block.at, failed: block.stopReason !== "completed" })
    }
  }
  return blocks.flatMap((block) => {
    if (!idle.has(block.turnId)) return [block]
    if (block.kind === "user" || (block.kind === "notice" && block.level === "info")) return []
    return block.kind === "idle_compaction" ? [settled.get(block.turnId)!] : [block]
  })
}

type TurnEndBlock = Extract<Block, { kind: "turn_end" }>

/** Work that belongs to a response segment, as opposed to lines recorded
 * after a turn (markers, cards) that stay with the settled segment. */
function isResponseBlock(block: Block): boolean {
  return (
    block.kind === "assistant" ||
    block.kind === "tool" ||
    block.kind === "approval" ||
    block.kind === "image" ||
    block.kind === "visual" ||
    block.kind === "browser_open" ||
    block.kind === "runtime_task" ||
    block.kind === "user"
  )
}

/** Settle one segment: replace the last end only when nothing reopened or
 * worked after it, else append this segment's own end. */
function settleSegment(blocks: Block[], end: TurnEndBlock): Block[] {
  let lastEnd = -1
  blocks.forEach((block, index) => {
    if (block.kind === "turn_end" && block.turnId === end.turnId) lastEnd = index
  })
  if (lastEnd >= 0) {
    const previous = blocks[lastEnd]!
    const reopened = previous.kind === "turn_end" && previous.resumedSeq !== undefined
    const worked = blocks
      .slice(lastEnd + 1)
      .some((block) => block.turnId === end.turnId && isResponseBlock(block))
    if (!reopened && !worked) return replaceAt(blocks, lastEnd, end)
  }
  return [...blocks, end]
}

function finishTurn(blocks: Block[], turnId: TurnId): Block[] {
  return blocks.map((b) =>
    b.turnId === turnId && (b.kind === "assistant" || b.kind === "tool") && !b.complete ? { ...b, complete: true } : b,
  )
}

/** `turn_failed` carries no duration: time it as the daemon's stored transcript does, from the turn's first
 *  message, or from its latest reopening when a settled turn resumed. */
function failedTurnDuration(blocks: Block[], turnId: string, at: string): number {
  let start: string | undefined
  for (const block of blocks) {
    if (block.turnId !== turnId) continue
    if (block.kind === "turn_end" && block.resumedAt) start = block.resumedAt
    else if (block.kind === "user" && start === undefined) start = block.at
  }
  const ms = start === undefined ? NaN : Date.parse(at) - Date.parse(start)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function findLast(blocks: Block[], id: string): number {
  for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]!.id === id) return i
  return -1
}

function replaceAt<T>(arr: T[], idx: number, value: T): T[] {
  const out = arr.slice()
  out[idx] = value
  return out
}

// ---- turn grouping for the transcript view ----

export interface TurnGroup {
  turnId: TurnId
  /** Identity of this response segment: the turn id for its first response,
   * `turnId@seq` for a late report's segment. Row state and fold expansion
   * key on this; daemon operations keep using `turnId`. */
  key: string
  /** When this segment started: the prompt, or the late report that reopened
   * the turn. Elapsed time counts from here, never across the idle wait. */
  startedAt: string
  /** A late report's segment of an already settled turn. */
  continuation: boolean
  user: Extract<Block, { kind: "user" }> | null
  /** Tool calls, thinking, notices and intermediate assistant text, in order. */
  images: Extract<Block, { kind: "image" }>[]
  visuals?: Extract<Block, { kind: "visual" }>[]
  /** Pages a command asked to open (`browser_open`). Shown under the turn whether or not its work is folded. */
  pages?: Extract<Block, { kind: "browser_open" }>[]
  /** How many `work` blocks preceded the first visual. GPUIX does not use it: it renders a turn's
   * visuals, apps and pages in one slot after the work, live or settled (`Turn.tsx`), so a card
   * that waits is at the bottom and never moves; mobile orders live rows by `seq`. */
  visualsAt?: number
  /** Root tool calls that opened an MCP App: each shows as its app, in place of its row in `work`. */
  apps?: Extract<Block, { kind: "tool" }>[]
  work: Block[]
  /** Whole terminal root message. It is deliberately absent until settlement. */
  answer: Extract<Block, { kind: "assistant" }> | null
  /** Tail segment currently receiving root text, rendered in place while live. */
  liveTextId: string | null
  /** Tail segment still receiving reasoning. A message completes only when the
   * provider settles it, so earlier segments followed by text, a tool call or
   * any other block have finished thinking even though they are not complete. */
  liveThinkingId: string | null
  approvals: Extract<Block, { kind: "approval" }>[]
  end: Extract<Block, { kind: "turn_end" }> | null
  reverted: Extract<Block, { kind: "reverted" }> | null
  /** A revert discarded this turn's workspace changes: the revert targeted this turn or an earlier one, and this
   * turn had already run when the revert landed. Turns started after the revert are new work and stay false. */
  discarded: boolean
  /** A rewind (either kind) took this turn out of the conversation: it targeted this turn or an earlier one.
   * `discarded` is the subset whose files were also restored away. */
  rewound: boolean
  /** Group worktree threads: repositories that changed outside the worktree during this turn. */
  outside?: Extract<Block, { kind: "outside_repo_changed" }>[]
  /** Edits this turn's tool records show outside the thread's folder, in the order they were recorded. */
  outsideEdits?: Extract<Block, { kind: "outside_edits_detected" }>[]
  /** Pull requests this turn created or pushed to, in the order they were linked. */
  pulls?: Extract<Block, { kind: "pull_request" }>[]
  /** Pal consultations attached to this turn. */
  consultations?: PalConsultationBlock[]
  /** Lines after this turn: "New session" (`/clear`) and model/effort changes, in order. */
  markers?: Extract<Block, { kind: "session_cleared" | "settings_changed" | "forked" | "context_changed" | "agent_updated" }>[]
  running: boolean
}

type AssistantBlock = Extract<Block, { kind: "assistant" }>
type ToolBlock = Extract<Block, { kind: "tool" }>
type RuntimeTaskBlock = Extract<Block, { kind: "runtime_task" }>

export interface WorkHierarchy {
  roots: Block[]
  childrenByParent: Map<string, ToolBlock[]>
  agentOwnedByTask: Map<string, ToolBlock[]>
  taskChildrenByParent: Map<string, RuntimeTaskBlock[]>
}

/**
 * Keep provider-owned tool activity beneath the tool that launched it. Unknown
 * parents remain at the root so a partial or older transcript never hides work.
 */
export function buildWorkHierarchy(blocks: readonly Block[]): WorkHierarchy {
  const toolIds = new Set(
    blocks.flatMap((block) => (block.kind === "tool" ? [block.call.id] : [])),
  )
  const toolParents = new Map(
    blocks.flatMap((block) => {
      if (block.kind !== "tool") return []
      const parentId = block.call.parent_id
      return parentId && parentId !== block.call.id && toolIds.has(parentId)
        ? [[block.call.id, parentId] as const]
        : []
    }),
  )
  const roots: Block[] = []
  const childrenByParent = new Map<string, ToolBlock[]>()
  const agentOwnedByTask = new Map<string, ToolBlock[]>()
  const taskIds = new Set(blocks.flatMap((block) => (block.kind === "runtime_task" ? [block.task.id] : [])))
  const taskChildrenByParent = new Map<string, RuntimeTaskBlock[]>()

  for (const block of blocks) {
    if (block.kind === "runtime_task") {
      if (block.task.tool_call_id && toolIds.has(block.task.tool_call_id)) continue
      const parentId = block.task.parent_id
      if (parentId && parentId !== block.task.id && taskIds.has(parentId)) { // see `isHiddenBetweenText`
        const children = taskChildrenByParent.get(parentId) ?? []
        children.push(block)
        taskChildrenByParent.set(parentId, children)
      } else {
        roots.push(block)
      }
      continue
    }
    if (block.kind !== "tool") {
      roots.push(block)
      continue
    }

    const parentId = block.call.parent_id
    const ancestors = new Set([block.call.id])
    let ancestorId = parentId ?? undefined
    while (ancestorId && !ancestors.has(ancestorId)) {
      ancestors.add(ancestorId)
      ancestorId = toolParents.get(ancestorId)
    }
    const cyclic = ancestorId !== undefined

    if (!parentId || parentId === block.call.id || !toolIds.has(parentId) || cyclic) {
      if (block.origin?.kind === "agent") {
        const owned = agentOwnedByTask.get(block.origin.task_id) ?? []
        owned.push(block)
        agentOwnedByTask.set(block.origin.task_id, owned)
        continue
      }
      roots.push(block)
      continue
    }
    const children = childrenByParent.get(parentId) ?? []
    children.push(block)
    childrenByParent.set(parentId, children)
  }

  return { roots, childrenByParent, agentOwnedByTask, taskChildrenByParent }
}

/**
 * A provider can emit a single token and then spend seconds preparing the
 * remainder. Keep the live status visible until the fragment has enough
 * meaning to read as output, instead of presenting a visibly stalled glyph.
 */
export function shouldRevealLiveText(text: string, complete: boolean): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (complete) return true
  // Eleven code points occupy at most 22 UTF-16 units. Only count the
  // ambiguous short strings, especially for long unbroken code or URLs.
  return trimmed.length > 22 || /\s/u.test(text) || (trimmed.length >= 12 && Array.from(trimmed).length >= 12)
}

function splitAssistantForPresentation(block: AssistantBlock): {
  answer: AssistantBlock | null
  reasoning: AssistantBlock | null
} {
  return {
    answer: block.text.trim() ? (block.thinking ? { ...block, thinking: "" } : block) : null,
    reasoning: block.thinking.trim()
      ? { ...block, id: `reasoning:${block.id}`, text: "" }
      : null,
  }
}

/**
 * Rejoin the segments of one message (a provider may split its text across tool
 * calls) into a single block, concatenating text and thinking in order. Raw
 * concatenation reconstructs the original message exactly, so an inline code
 * span or word cut by a tool boundary is made whole again.
 */
function joinSegments(segs: AssistantBlock[]): AssistantBlock {
  const last = segs[segs.length - 1]!
  return {
    ...last,
    id: `answer:${last.messageId}`,
    text: segs.map((s) => s.text).join(""),
    thinking: segs.map((s) => s.thinking).join(""),
    complete: segs.every((s) => s.complete),
  }
}

/** Join adjacent unmarked tail assistant answers into one delivered reply. */
function joinAdjacentAnswers(parts: readonly AssistantBlock[]): AssistantBlock {
  const last = parts[parts.length - 1]!
  let text = ""
  for (const part of parts) {
    if (!text || part.text.startsWith("\n") || text.endsWith("\n\n")) text += part.text
    else if (text.endsWith("\n")) text += `\n${part.text}`
    else text += `\n\n${part.text}`
  }
  return {
    ...last,
    id: `answer:${last.messageId}`,
    text,
    thinking: "",
    complete: parts.every((part) => part.complete),
  }
}

/**
 * Collect contiguous trailing root assistant message ids that form one reply when
 * `turn_end.terminalMessageId` is null (e.g. ACP V1 turns split by a background
 * wakeup with no intervening tool call). Never crosses `endSeq` or any visible
 * non-assistant block.
 */
function trailingUnmarkedAnswerIds(
  work: readonly Block[],
  endSeq: number,
  images: readonly Block[] = [],
  apps: readonly Block[] = [],
): string[] {
  let lastIdx = -1
  let lastBlock: AssistantBlock | null = null
  for (let i = work.length - 1; i >= 0; i--) {
    const w = work[i]!
    if (w.kind === "assistant" && w.text.trim()) {
      lastIdx = i
      lastBlock = w
      break
    }
  }
  if (!lastBlock) return []
  const afterEnd = lastBlock.seq > endSeq
  let floorSeq = Number.NEGATIVE_INFINITY
  for (const sep of images) {
    if ((sep.seq > endSeq) === afterEnd && sep.seq < lastBlock.seq && sep.seq > floorSeq) floorSeq = sep.seq
  }
  for (const sep of apps) {
    if ((sep.seq > endSeq) === afterEnd && sep.seq < lastBlock.seq && sep.seq > floorSeq) floorSeq = sep.seq
  }
  const ids = [lastBlock.messageId]
  const seen = new Set(ids)
  let toolIds: Set<string> | null = null
  let taskIds: Set<string> | null = null
  const hasTool = (id: string) => {
    toolIds ??= new Set(work.flatMap((block) => (block.kind === "tool" ? [block.call.id] : [])))
    return toolIds.has(id)
  }
  const hasTask = (id: string) => {
    taskIds ??= new Set(work.flatMap((block) => (block.kind === "runtime_task" ? [block.task.id] : [])))
    return taskIds.has(id)
  }
  for (let i = lastIdx - 1; i >= 0; i--) {
    const w = work[i]!
    if ((w.seq > endSeq) !== afterEnd || w.seq <= floorSeq) break
    if (w.kind === "assistant") {
      if (w.text.trim() && !seen.has(w.messageId)) {
        seen.add(w.messageId)
        ids.push(w.messageId)
      }
      continue
    }
    if (!isHiddenBetweenText(w, hasTool, hasTask)) break
  }
  ids.reverse()
  return ids
}

const joinedSegments = new WeakMap<AssistantBlock, { parts: readonly AssistantBlock[]; joined: AssistantBlock }>()

/**
 * One block for the pieces of a message that nothing visible separates. It keeps
 * the first piece's id and position so the row does not remount, concatenates
 * text and reasoning exactly, and is reused while its pieces are unchanged.
 */
function mergeSegments(parts: readonly AssistantBlock[]): AssistantBlock {
  const last = parts[parts.length - 1]!
  const cached = joinedSegments.get(last)
  if (cached && cached.parts.length === parts.length && cached.parts.every((part, index) => part === parts[index])) return cached.joined
  const joined: AssistantBlock = {
    ...parts[0]!,
    text: parts.map((part) => part.text).join(""),
    thinking: parts.map((part) => part.thinking).join(""),
    thinkingComplete: parts.every((part) => !part.thinking || part.thinkingComplete === true),
    complete: parts.every((part) => part.complete),
  }
  joinedSegments.set(last, { parts, joined })
  return joined
}

/**
 * Repair a message that an older projection cut in two where nothing is drawn
 * between the pieces (a subagent's tool call, a task update): join the pieces
 * so they render as one Markdown document. Stored events stay as they were.
 * Pieces separated by anything drawn stay separate, in order.
 */
function joinHiddenSplits(work: Block[]): Block[] {
  const seen = new Set<string>()
  let split = false
  for (const block of work) {
    if (block.kind !== "assistant") continue
    if (seen.has(block.messageId)) { split = true; break }
    seen.add(block.messageId)
  }
  if (!split) return work

  const toolIds = new Set<string>()
  const taskIds = new Set<string>()
  for (const block of work) {
    if (block.kind === "tool") toolIds.add(block.call.id)
    else if (block.kind === "runtime_task") taskIds.add(block.task.id)
  }
  const hasTool = (id: string) => toolIds.has(id)
  const hasTask = (id: string) => taskIds.has(id)

  const out: Block[] = []
  const parts = new Map<number, AssistantBlock[]>()
  let merged = false
  for (const block of work) {
    if (block.kind === "assistant") {
      let at = out.length - 1
      while (at >= 0 && out[at]!.kind !== "assistant" && isHiddenBetweenText(out[at]!, hasTool, hasTask)) at--
      const previous = out[at]
      if (previous?.kind === "assistant" && previous.messageId === block.messageId && sameOrigin(previous.origin, block.origin)) {
        const pieces = parts.get(at) ?? [previous]
        pieces.push(block)
        parts.set(at, pieces)
        merged = true
        continue
      }
    }
    out.push(block)
  }
  if (!merged) return work
  for (const [index, pieces] of parts) out[index] = mergeSegments(pieces)
  return out
}

/** Keep unchanged turns referentially stable while another turn streams.
 * Each transcript owns its cache; rewinds and thread switches release old entries. */
export function createTurnGrouper(): (blocks: Block[]) => TurnGroup[] {
  type Entry = { blocks: Block[]; groups: TurnGroup[] }
  let cache = new Map<TurnId, Entry>()
  let previousBlocks: Block[] | null = null
  let previousGroups: TurnGroup[] = []
  let hasReverts = false

  const rebuild = (blocks: Block[]): TurnGroup[] => {
    const byTurn = new Map<TurnId, Block[]>()
    hasReverts = false
    for (const block of blocks) {
      if (block.kind === "reverted") hasReverts = true
      const turn = byTurn.get(block.turnId)
      if (turn) turn.push(block)
      else byTurn.set(block.turnId, [block])
    }
    const next = new Map<TurnId, Entry>()
    const groups: TurnGroup[] = []
    for (const [turnId, turnBlocks] of byTurn) {
      const previous = cache.get(turnId)
      let entry: Entry
      if (previous && previous.blocks.length === turnBlocks.length &&
        turnBlocks.every((block, index) => block === previous.blocks[index])) {
        entry = previous
      } else {
        entry = { blocks: turnBlocks, groups: groupTurns(turnBlocks) }
      }
      next.set(turnId, entry)
      groups.push(...entry.groups)
    }
    // Discarded and rewound are cross-turn facts (a revert on an earlier turn discards this one), so the
    // per-turn grouping above cannot see them. Recompute over every block; a cached group whose flags flip
    // gets a fresh object so memoized turn rows re-render instead of keeping the pre-revert card.
    const discarded = discardedTurnIds(blocks)
    const rewound = rewoundTurnIds(blocks)
    groups.forEach((group, index) => {
      const discardedFlag = discarded.has(group.turnId)
      const rewoundFlag = rewound.has(group.turnId)
      if (group.discarded === discardedFlag && group.rewound === rewoundFlag) return
      const entry = next.get(group.turnId)!
      const updated = { ...group, discarded: discardedFlag, rewound: rewoundFlag }
      const at = entry.groups.findIndex((candidate) => candidate.key === group.key)
      if (at >= 0) entry.groups[at] = updated
      groups[index] = updated
    })
    cache = next
    previousBlocks = blocks
    previousGroups = groups
    return groups
  }

  return (blocks) => {
    if (blocks === previousBlocks) return previousGroups

    // Streaming reducers preserve every unchanged block reference. The common
    // case therefore has exactly one replacement: update only that running
    // turn instead of allocating a map and arrays for the whole transcript.
    if (previousBlocks && blocks.length === previousBlocks.length) {
      let changedIndex = -1
      for (let index = 0; index < blocks.length; index++) {
        if (blocks[index] === previousBlocks[index]) continue
        if (changedIndex !== -1) return rebuild(blocks)
        changedIndex = index
      }
      if (changedIndex === -1) {
        previousBlocks = blocks
        return previousGroups
      }

      const before = previousBlocks[changedIndex]!
      const after = blocks[changedIndex]!
      const entry = before.turnId === after.turnId ? cache.get(after.turnId) : undefined
      const turnIndex = entry?.blocks.indexOf(before) ?? -1
      const segmentIndex = entry?.groups.findIndex((group) => group.running && group.work.includes(before)) ?? -1
      const segment = segmentIndex >= 0 ? entry!.groups[segmentIndex]! : undefined
      const workIndex = segment ? segment.work.indexOf(before) : -1
      if (entry && segment && turnIndex !== -1 && workIndex !== -1 && before.kind === after.kind) {
        // `entry.blocks` is private cache state. Updating it in place avoids a
        // second large pointer array; exposed group arrays remain immutable.
        entry.blocks[turnIndex] = after
        const work = segment.work.slice()
        work[workIndex] = after
        const group = { ...segment, work }
        if (after.kind === "approval") {
          const approvalIndex = group.approvals.indexOf(before as Extract<Block, { kind: "approval" }>)
          if (approvalIndex !== -1) {
            group.approvals = group.approvals.slice()
            group.approvals[approvalIndex] = after
          }
        }
        Object.assign(group, liveTailIds(work))
        entry.groups[segmentIndex] = group
        const groups = previousGroups.slice()
        groups[previousGroups.indexOf(segment)] = group
        previousBlocks = blocks
        previousGroups = groups
        return groups
      }
    }
    // A new block on the final turn can only change that turn's groups.
    // Rewinds are cross-turn, and any changed prefix requires a full rebuild.
    if (previousBlocks && !hasReverts && blocks.length === previousBlocks.length + 1) {
      const tail = blocks[blocks.length - 1]!
      const entry = cache.get(tail.turnId)
      if (tail.kind !== "reverted" && entry?.groups.length && previousGroups.at(-1) === entry.groups.at(-1)) {
        for (let i = 0; i < previousBlocks.length; i++) {
          if (blocks[i] !== previousBlocks[i]) return rebuild(blocks)
        }
        const turn = [...entry.blocks, tail]
        const groups = groupTurns(turn)
        cache.set(tail.turnId, { blocks: turn, groups })
        previousBlocks = blocks
        previousGroups = previousGroups.slice(0, -entry.groups.length).concat(groups)
        return previousGroups
      }
    }
    return rebuild(blocks)
  }
}

/** Only the tail of a running turn can still be streaming. Reasoning ends once
 * the provider closes it or the same segment starts its text. */
function liveTailIds(work: readonly Block[]): Pick<TurnGroup, "liveTextId" | "liveThinkingId"> {
  // Work hidden between text (a subagent's tool call) can trail the live segment.
  let end = work.length - 1
  if (end >= 0 && work[end]!.kind !== "assistant") {
    const hasTool = (id: string) => work.some((block) => block.kind === "tool" && block.call.id === id)
    const hasTask = (id: string) => work.some((block) => block.kind === "runtime_task" && block.task.id === id)
    while (end >= 0 && work[end]!.kind !== "assistant" && isHiddenBetweenText(work[end]!, hasTool, hasTask)) end--
  }
  const tail = work[end]
  if (tail?.kind !== "assistant" || tail.complete) return { liveTextId: null, liveThinkingId: null }
  const hasText = !!tail.text.trim()
  return {
    liveTextId: hasText ? tail.id : null,
    liveThinkingId: !hasText && !tail.thinkingComplete && tail.thinking.trim() ? tail.id : null,
  }
}

/** A pull request card's row key: stable across reloads and live events, the same pull request once per turn. */
export function pullRequestBlockId(turnId: TurnId, link: Pick<PullRequestLink, "owner" | "repo" | "number">): string {
  return `pr:${turnId}:${link.owner.toLowerCase()}/${link.repo.toLowerCase()}#${link.number}`
}

const removedByHistory = new WeakMap<readonly Block[], ReadonlySet<TurnId>>()

/**
 * The turns a rewind took out of the conversation. Rewinding to before the target turn drops the target and
 * every turn that had already run after it; a turn that starts after the rewind event is new work and stays.
 * Turn order is first appearance in `blocks`; a turn's start is its earliest non-revert block, so the revert
 * marker itself never moves its target. With `filesOnly`, only rewinds that restored files count: those turns
 * also lost their workspace changes.
 */
/**
 * Every turn a rewind in `blocks` removed: the recorded ids when the daemon
 * kept them, otherwise derived from turn order at the rewind point. A turn
 * that started after a rewind is new work and is never included by it.
 */
function removedTurnIdSet(blocks: readonly Block[]): Set<TurnId> {
  const removed = new Set<TurnId>()
  let derived: Set<TurnId> | null = null
  for (const block of blocks) {
    if (block.kind !== "reverted") continue
    if (block.removedTurnIds?.length) {
      for (const turnId of block.removedTurnIds) removed.add(turnId)
    } else {
      derived ??= rewoundTurnIds(blocks)
      for (const turnId of derived) removed.add(turnId)
    }
  }
  return removed
}

export function rewoundTurnIds(blocks: readonly Block[], filesOnly = false): Set<TurnId> {
  if (!blocks.some((block) => block.kind === "reverted")) return new Set()
  const order: TurnId[] = []
  const startSeq = new Map<TurnId, number>()
  const reverts: Extract<Block, { kind: "reverted" }>[] = []
  for (const block of blocks) {
    if (!startSeq.has(block.turnId)) {
      startSeq.set(block.turnId, Number.POSITIVE_INFINITY)
      order.push(block.turnId)
    }
    if (block.kind === "reverted") {
      if (!filesOnly || block.filesRestored) reverts.push(block)
    } else if (block.seq < startSeq.get(block.turnId)!) startSeq.set(block.turnId, block.seq)
  }
  const rewound = new Set<TurnId>()
  for (const revert of reverts) {
    const target = order.indexOf(revert.turnId)
    if (target < 0) continue
    for (let i = target; i < order.length; i++) {
      const turnId = order[i]!
      if (startSeq.get(turnId)! < revert.seq) rewound.add(turnId)
    }
  }
  return rewound
}

/** The turns whose workspace changes a file-restoring revert discarded. */
export function discardedTurnIds(blocks: readonly Block[]): Set<TurnId> {
  return rewoundTurnIds(blocks, true)
}

export function groupTurns(blocks: Block[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  const currentByTurn = new Map<TurnId, TurnGroup>()
  const segmentsByTurn = new Map<TurnId, number>()
  const newSegment = (turnId: TurnId, first: Block | null, startedAt: string, keySeq: number): TurnGroup => {
    const segment = segmentsByTurn.get(turnId) ?? 0
    segmentsByTurn.set(turnId, segment + 1)
    const g: TurnGroup = {
      turnId,
      key: segment === 0 ? turnId : `${turnId}@${keySeq}`,
      startedAt: startedAt || first?.at || "",
      continuation: segment > 0,
      user: null,
      images: [],
      work: [],
      answer: null,
      liveTextId: null,
      liveThinkingId: null,
      approvals: [],
      end: null,
      reverted: null,
      discarded: false,
      rewound: false,
      running: false,
    }
    currentByTurn.set(turnId, g)
    groups.push(g)
    return g
  }
  // Work after a settled segment is a late report's own response, with its
  // own fold and elapsed time. Lines recorded after a turn (markers, cards)
  // stay with the settled segment unless a resume already reopened it.
  const get = (b: Block): TurnGroup => {
    const current = currentByTurn.get(b.turnId)
    if (!current) return newSegment(b.turnId, b, b.at, b.seq)
    if (current.end && b.seq > current.end.seq) {
      const resumedSeq = current.end.resumedSeq
      const afterResume = resumedSeq !== undefined && b.seq > resumedSeq
      if (isResponseBlock(b) || b.kind === "turn_end" || (afterResume && b.kind === "notice")) {
        return newSegment(b.turnId, b, current.end.resumedAt ?? b.at, resumedSeq ?? b.seq)
      }
    }
    return current
  }
  for (const b of blocks) {
    if (b.kind === "assistant" && b.complete && !b.text.trim() && !b.thinking.trim()) continue
    const g = get(b)
    if (b.kind === "tool" && b.mcpApp && b.origin.kind === "root") {
      (g.apps ??= []).push(b)
      continue
    }
    switch (b.kind) {
      case "user":
        if (!g.user) g.user = b
        else g.work.push(b)
        break
      case "browser_open":
        (g.pages ??= []).push(b)
        break
      case "visual":
        if (!g.visuals) {
          g.visuals = []
          g.visualsAt = g.work.length
        }
        g.visuals.push(b)
        break
      case "approval":
        g.approvals.push(b)
        g.work.push(b)
        break
      case "turn_end":
        g.end = b
        break
      case "reverted":
        g.reverted = b
        break
      case "outside_repo_changed":
        (g.outside ??= []).push(b)
        break
      case "outside_edits_detected":
        (g.outsideEdits ??= []).push(b)
        break
      case "pull_request":
        (g.pulls ??= []).push(b)
        break
      case "pal_consultation":
        (g.consultations ??= []).push(b)
        break
      case "session_cleared":
      case "settings_changed":
      case "context_changed":
      case "agent_updated":
      case "forked":
        (g.markers ??= []).push(b)
        break
      default:
        g.work.push(b)
    }
  }
  // A resume with no work yet still opens the segment, so its working header
  // counts from the report instead of the original prompt.
  for (const current of [...currentByTurn.values()]) {
    if (!current.end?.resumedAt) continue
    const at = groups.indexOf(current)
    const g = newSegment(current.turnId, null, current.end.resumedAt, current.end.resumedSeq ?? current.end.seq)
    groups.splice(groups.indexOf(g), 1)
    groups.splice(at + 1, 0, g)
  }
  const discarded = discardedTurnIds(blocks)
  const rewound = rewoundTurnIds(blocks)
  for (const g of groups) {
    g.discarded = discarded.has(g.turnId)
    g.rewound = rewound.has(g.turnId)
    if (g.user) g.startedAt = g.user.at
    const hasPalMentions = !!g.user?.pal_mentions?.length
      || !!(g.consultations?.length)
      || (g.user?.message?.parts ? extractPalMentions(g.user.message.parts).length > 0 : false)
    const palOnly = hasPalMentions
      && !g.continuation
      && g.work.length === 0
      && g.approvals.length === 0
      && !(g.visuals?.length)
      && !(g.pages?.length)
      && !(g.apps?.length)
    g.running = !g.end && ((!!g.user && !palOnly) || g.continuation)
    // Explicit assistant image messages belong with the delivered response.
    // While running they stay in sequence; tool-result screenshots never enter
    // this gallery and remain inside their originating tool.
    if (!g.running) {
      g.images = g.work.filter((block): block is Extract<Block, { kind: "image" }> => block.kind === "image")
      g.work = g.work.filter((block) => block.kind !== "image")
    }
    g.work = joinHiddenSplits(g.work)
    // A final answer is a lifecycle fact, not a guess based on whichever
    // assistant message happened to arrive last. Until TurnCompleted, every
    // root message remains chronological narration in `work`.
    let termId = g.end?.terminalMessageId ?? null
    let answerIds: string[] = []
    if (termId !== null) {
      answerIds = [termId]
    } else if (g.end) {
      answerIds = trailingUnmarkedAnswerIds(g.work, g.end.seq, g.images, g.apps ?? [])
      if (answerIds.length === 1) termId = answerIds[0]!
    }
    if (termId !== null) {
      const segs = g.work.filter((w): w is AssistantBlock => w.kind === "assistant" && w.messageId === termId)
      // A bounded history page may contain the completion record before the
      // final message's older entries have been loaded.
      if (!segs.length) continue
      const { answer, reasoning } = splitAssistantForPresentation(joinSegments(segs))
      g.answer = answer
      // Drop the joined segments from work, keeping the reasoning where the
      // message began so its collapsible thinking stays in reading order.
      const firstIdx = g.work.findIndex((w) => w.kind === "assistant" && w.messageId === termId)
      g.work = g.work.flatMap((w, i) =>
        w.kind === "assistant" && w.messageId === termId ? (i === firstIdx && reasoning ? [reasoning] : []) : [w],
      )
    } else if (answerIds.length > 1) {
      const idSet = new Set(answerIds)
      const parts: AssistantBlock[] = []
      const reasoningAt = new Map<number, AssistantBlock>()
      for (const id of answerIds) {
        const segs = g.work.filter((w): w is AssistantBlock => w.kind === "assistant" && w.messageId === id)
        if (!segs.length) continue
        const { answer, reasoning } = splitAssistantForPresentation(joinSegments(segs))
        if (answer) parts.push(answer)
        if (reasoning) {
          const firstIdx = g.work.findIndex((w) => w.kind === "assistant" && w.messageId === id)
          if (firstIdx >= 0) reasoningAt.set(firstIdx, reasoning)
        }
      }
      if (parts.length > 0) {
        g.answer = joinAdjacentAnswers(parts)
        g.work = g.work.flatMap((w, i) =>
          w.kind === "assistant" && idSet.has(w.messageId) ? (reasoningAt.has(i) ? [reasoningAt.get(i)!] : []) : [w],
        )
      }
    }
    if (g.running) Object.assign(g, liveTailIds(g.work))
  }
  return groups
}


// One row per window: a provider can name the same 5-hour window differently
// in a live read and an in-turn report. A sparse update without a window
// matches by name.
type Limit = NonNullable<ProviderUsage["limits"]>[number]
const sameLimit = (old: Limit, next: Limit) => old.window_minutes != null && next.window_minutes != null ? old.window_minutes === next.window_minutes : old.name === next.name

/**
 * The daemon's `UsageLimit::take_reset_from`: a reported time wins, reported text
 * replaces a time that passed but not one still ahead, and silence keeps what was known.
 */
function mergedReset(old: Limit | undefined, next: Limit, now = Date.now()): Pick<Limit, "resets_at" | "resets_text"> {
  // Text rides along only when there is some, as it does on the wire.
  const reset = (resets_at: number | null, resets_text?: string | null) => (resets_text ? { resets_at, resets_text } : { resets_at })
  if (next.resets_at != null) return reset(next.resets_at)
  if (next.resets_text) return old?.resets_at != null && old.resets_at * 1000 > now ? reset(old.resets_at) : reset(null, next.resets_text)
  return reset(old?.resets_at ?? null, old?.resets_text)
}

function mergeProviderUsage(previous: ProviderUsage | undefined, next: ProviderUsage): ProviderUsage {
  const limits = [...(previous?.limits ?? [])]
  for (const reported of next.limits ?? []) {
    const { resets_text: _, ...limit } = reported
    const index = limits.findIndex((old) => sameLimit(old, limit))
    const old = index >= 0 ? limits[index] : undefined
    const merged = { ...limit, window_minutes: limit.window_minutes ?? old?.window_minutes ?? null, ...mergedReset(old, reported) }
    if (index >= 0) limits[index] = merged
    else limits.push(merged)
  }
  return { ...previous, ...next, limits }
}

/** The usage without its context part, as `project_provider_usage` folds a context refresh. */
function withoutContext(usage: ProviderUsage | undefined): ProviderUsage | undefined {
  if (!usage?.limits?.length) return undefined
  return { limits: usage.limits }
}

/** After a compaction: a reported size is the fresh figure; without one the meter
 * reads unknown instead of keeping the pre-compaction count. */
function afterCompaction(state: ThreadState, after: number | null): Pick<ThreadState, "providerUsage" | "contextMeter"> {
  const window = state.providerUsage?.context?.window_tokens
  if (after !== null && after >= 0 && window) return { providerUsage: { ...state.providerUsage, context: { used_tokens: after, window_tokens: window } }, contextMeter: undefined }
  return { providerUsage: withoutContext(state.providerUsage), contextMeter: "unknown" }
}

/** Every Pal consultation block that is currently running, in transcript order. */
export function activePalConsultations(blocks: readonly Block[]): PalConsultationBlock[] {
  return blocks.filter((block): block is PalConsultationBlock => block.kind === "pal_consultation" && block.status === "running")
}

export interface ThreadPalParticipant {
  palId: PalId
  palName: string
  palAvatar?: PalAvatar | null
  palHue?: number | null
  lastAt: string
  active: boolean
  count: number
}

/** Pals consulted in this thread, deduplicated by `palId` in first-participation order. */
export function threadPalParticipants(blocks: readonly Block[]): ThreadPalParticipant[] {
  const byPal = new Map<PalId, ThreadPalParticipant>()
  for (const block of blocks) {
    if (block.kind !== "pal_consultation") continue
    const existing = byPal.get(block.palId)
    if (!existing) {
      byPal.set(block.palId, {
        palId: block.palId,
        palName: block.palName,
        palAvatar: block.palAvatar ?? null,
        palHue: block.palHue ?? null,
        lastAt: block.at,
        active: block.status === "running",
        count: 1,
      })
    } else {
      existing.palName = block.palName || existing.palName
      if (block.palAvatar !== undefined) existing.palAvatar = block.palAvatar
      if (block.palHue !== undefined) existing.palHue = block.palHue
      if (block.at.localeCompare(existing.lastAt) >= 0) existing.lastAt = block.at
      existing.active = existing.active || block.status === "running"
      existing.count += 1
    }
  }
  return [...byPal.values()]
}
