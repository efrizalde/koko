// Pure extraction of Pal-meaningful actions from a turn's work blocks.
// Zero React or store imports so it stays fast and deterministic to unit test.
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { JsonValue, Pal, RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { palThreads } from '../../../../packages/koko-client/src/pals.ts'
import { findToolJson } from '../../../../packages/koko-client/src/nativeToolResult.ts'
import { parseDelegateInput, parseDelegateResult } from '../../../../packages/koko-client/src/orchestrationTools.ts'
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'

export type PalRelayStatus = 'sending' | 'sent' | 'failed'
export type PalThreadActionKind = 'started' | 'messaged' | 'renamed' | 'snoozed' | 'stopped' | 'archived' | 'deleted'
export type PalThreadActionStatus = 'running' | 'done' | 'failed'

export interface PalRelayAction {
  kind: 'pal_relay'
  callId: string
  targetPalId: string
  targetPalName: string
  targetThreadId: string
  messagePreview: string
  replyPreview?: string
  status: PalRelayStatus
}

export interface PalThreadAction {
  kind: 'thread_action'
  callId: string
  action: PalThreadActionKind
  threadId?: string
  taskId?: string
  operationId?: string
  machineId?: string
  title?: string
  summary?: string
  status: PalThreadActionStatus
}

export type PalTurnAction = PalRelayAction | PalThreadAction

const MAX_PREVIEW_CHARS = 140
const MAX_TITLE_CHARS = 72

const PAL_TOOL_PATTERN =
  /(?:^|[^a-z0-9])(koko_thread_send|koko_agent_delegate|koko_thread_rename|koko_thread_snooze|koko_thread_interrupt|koko_thread_archive|koko_thread_delete)$/

type RecognizedTool =
  | 'koko_thread_send'
  | 'koko_agent_delegate'
  | 'koko_thread_rename'
  | 'koko_thread_snooze'
  | 'koko_thread_interrupt'
  | 'koko_thread_archive'
  | 'koko_thread_delete'

function recognizeTool(name: string): RecognizedTool | null {
  const match = PAL_TOOL_PATTERN.exec(name.toLowerCase())
  return match ? (match[1] as RecognizedTool) : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function safeParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function parseObject(value: unknown): Record<string, unknown> {
  const obj = asRecord(value)
  if (obj) return obj
  if (typeof value === 'string') {
    const parsed = asRecord(safeParseJson(value))
    if (parsed) return parsed
  }
  return {}
}

function parseOutputRecord(output: JsonValue | null | undefined): Record<string, unknown> | null {
  if (output == null) return null
  const unwrapped = findToolJson(output, (v) => v)
  if (unwrapped) return unwrapped
  if (typeof output === 'string') {
    const parsed = asRecord(safeParseJson(output))
    if (parsed) return parsed
  }
  return asRecord(output)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(record[key])
    if (value) return value
  }
  return undefined
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${graphemePrefixWithinUnits(normalized, maxChars - 1).trimEnd()}…`
}

function firstLine(text: string, maxChars: number): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) ?? ''
  return clipText(line, maxChars)
}

function extractReplyPreview(output: JsonValue | null | undefined, outObj: Record<string, unknown> | null): string | undefined {
  if (outObj) {
    const replyVal = outObj.reply
    const replyObj = asRecord(replyVal)
    const nested = replyObj ? firstText(replyObj, ['body', 'message', 'text', 'content']) : undefined
    if (nested) return clipText(nested, MAX_PREVIEW_CHARS)
    const direct =
      (typeof replyVal === 'string' ? nonEmptyString(replyVal) : undefined) ??
      firstText(outObj, ['reply_text', 'answer', 'response', 'result', 'content', 'summary'])
    if (direct) return clipText(direct, MAX_PREVIEW_CHARS)
  }
  if (typeof output === 'string') {
    const trimmed = output.trim()
    if (trimmed && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return clipText(trimmed, MAX_PREVIEW_CHARS)
    }
  }
  return undefined
}

function buildPalThreadIndex(pals: readonly Pal[], selfPalId: string): Map<string, Pal> {
  const index = new Map<string, Pal>()
  for (const pal of pals) {
    if (pal.id === selfPalId) continue
    if (pal.canonical_thread_id) index.set(pal.canonical_thread_id, pal)
    for (const threadId of palThreads(pal)) {
      if (threadId && !index.has(threadId)) index.set(threadId, pal)
    }
  }
  return index
}

function extractOutputThreadId(outObj: Record<string, unknown> | null): string | undefined {
  if (!outObj) return undefined
  const direct = firstText(outObj, ['thread_id', 'target_thread_id', 'to_thread_id'])
  if (direct) return direct
  const replyObj = asRecord(outObj.reply)
  const fromReply = replyObj ? nonEmptyString(replyObj.from_thread_id) : undefined
  if (fromReply) return fromReply
  return nonEmptyString(outObj.id)
}

function threadStatusFromTool(
  complete: boolean,
  isError: boolean,
  outObj: Record<string, unknown> | null,
  linkedTask?: RuntimeTask,
): PalThreadActionStatus {
  if (isError) return 'failed'
  const outStatus = nonEmptyString(outObj?.status)?.toLowerCase()
  if (outStatus === 'failed' || outStatus === 'cancelled' || outStatus === 'interrupted' || outStatus === 'error') {
    return 'failed'
  }
  if (linkedTask) {
    if (linkedTask.status === 'failed' || linkedTask.status === 'interrupted' || linkedTask.status === 'stopped') return 'failed'
    if (linkedTask.status === 'pending' || linkedTask.status === 'running' || linkedTask.status === 'waiting' || linkedTask.status === 'stopping') {
      return 'running'
    }
  }
  if (!complete) return 'running'
  if (outStatus === 'running' || outStatus === 'pending' || outStatus === 'queued') return 'running'
  return 'done'
}

export function extractPalTurnActions(
  work: readonly Block[],
  pals: readonly Pal[],
  selfPalId: string,
): PalTurnAction[] {
  const palByThread = buildPalThreadIndex(pals, selfPalId)
  const tasksByCallId = new Map<string, RuntimeTask>()
  for (const block of work) {
    if (block.kind === 'runtime_task' && block.task.tool_call_id) {
      tasksByCallId.set(block.task.tool_call_id, block.task)
    }
  }

  const seen = new Set<string>()
  const actions: PalTurnAction[] = []

  for (const block of work) {
    if (block.kind !== 'tool') continue
    const callId = block.call.id
    if (!callId || seen.has(callId)) continue

    const tool = recognizeTool(block.call.name)
    if (!tool) continue

    seen.add(callId)
    const input = parseObject(block.call.input)
    const outObj = parseOutputRecord(block.output)
    const linkedTask = tasksByCallId.get(callId)

    if (tool === 'koko_thread_send') {
      const targetThreadId =
        firstText(input, ['thread_id', 'target_thread_id', 'to_thread_id']) ??
        extractOutputThreadId(outObj)
      const message = firstText(input, ['message', 'body', 'text', 'prompt']) ?? ''
      const messagePreview = message ? clipText(message, MAX_PREVIEW_CHARS) : ''
      const targetPal = targetThreadId ? palByThread.get(targetThreadId) : undefined

      if (targetPal && targetThreadId) {
        const status: PalRelayStatus = !block.complete ? 'sending' : block.isError ? 'failed' : 'sent'
        const replyPreview = block.complete && !block.isError ? extractReplyPreview(block.output, outObj) : undefined
        actions.push({
          kind: 'pal_relay',
          callId,
          targetPalId: targetPal.id,
          targetPalName: targetPal.profile.name || 'Pal',
          targetThreadId,
          messagePreview,
          ...(replyPreview ? { replyPreview } : {}),
          status,
        })
      } else {
        actions.push({
          kind: 'thread_action',
          callId,
          action: 'messaged',
          ...(targetThreadId ? { threadId: targetThreadId } : {}),
          ...(messagePreview ? { summary: messagePreview } : {}),
          status: !block.complete ? 'running' : block.isError ? 'failed' : 'done',
        })
      }
      continue
    }

    if (tool === 'koko_agent_delegate') {
      const delegateInput = parseDelegateInput(block.call.input)
      const delegateResult = parseDelegateResult(block.output)
      const threadId =
        nonEmptyString(delegateResult?.threadId) ??
        extractOutputThreadId(outObj) ??
        firstText(input, ['thread_id'])
      const taskId = nonEmptyString(delegateResult?.taskId) ?? firstText(outObj ?? {}, ['task_id'])
      const operationId = !block.isError ? nonEmptyString(delegateInput.operationId) : undefined
      const machineId = nonEmptyString(delegateResult?.machine?.id)
      const promptText =
        nonEmptyString(delegateInput.task) ??
        firstText(input, ['task', 'prompt', 'goal', 'message', 'body'])
      const title =
        nonEmptyString(delegateResult?.title) ??
        firstText(outObj ?? {}, ['title']) ??
        nonEmptyString(delegateInput.title) ??
        firstText(input, ['title', 'role']) ??
        (linkedTask?.title ? clipText(linkedTask.title, MAX_TITLE_CHARS) : undefined) ??
        (promptText ? firstLine(promptText, MAX_TITLE_CHARS) : undefined)
      const summary = promptText
        ? clipText(promptText, MAX_PREVIEW_CHARS)
        : linkedTask?.detail
          ? clipText(linkedTask.detail, MAX_PREVIEW_CHARS)
          : undefined
      const outStatusObj = delegateResult?.status ? { ...(outObj ?? {}), status: delegateResult.status } : outObj
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'started',
        ...(threadId ? { threadId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(operationId ? { operationId } : {}),
        ...(machineId ? { machineId } : {}),
        ...(title ? { title: clipText(title, MAX_TITLE_CHARS) } : {}),
        ...(summary ? { summary } : {}),
        status: threadStatusFromTool(block.complete, block.isError, outStatusObj, linkedTask),
      })
      continue
    }

    const threadId = firstText(input, ['thread_id']) ?? extractOutputThreadId(outObj)
    const status = threadStatusFromTool(block.complete, block.isError, outObj, linkedTask)

    if (tool === 'koko_thread_rename') {
      const title = firstText(input, ['title', 'name']) ?? firstText(outObj ?? {}, ['title', 'name'])
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'renamed',
        ...(threadId ? { threadId } : {}),
        ...(title ? { title: clipText(title, MAX_TITLE_CHARS) } : {}),
        status,
      })
    } else if (tool === 'koko_thread_snooze') {
      const until = firstText(input, ['until', 'duration', 'snooze_until', 'reason'])
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'snoozed',
        ...(threadId ? { threadId } : {}),
        ...(until ? { summary: clipText(until, MAX_PREVIEW_CHARS) } : {}),
        status,
      })
    } else if (tool === 'koko_thread_interrupt') {
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'stopped',
        ...(threadId ? { threadId } : {}),
        status,
      })
    } else if (tool === 'koko_thread_archive') {
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'archived',
        ...(threadId ? { threadId } : {}),
        status,
      })
    } else if (tool === 'koko_thread_delete') {
      actions.push({
        kind: 'thread_action',
        callId,
        action: 'deleted',
        ...(threadId ? { threadId } : {}),
        status,
      })
    }
  }

  return actions
}

function normalizedTitle(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Resolve the live thread referenced by a `PalThreadAction`.
 * Checks delegated/subagent child threads (from `useChildThreads`) first, then top-level threads,
 * matching by thread id, delegation `task_id`, `operation_id`, and finally title fallback while
 * a delegated tool output is still hydrating.
 */
export function resolvePalThreadActionTarget(
  action: PalThreadAction,
  threads: readonly Thread[],
  children: readonly Thread[],
): Thread | undefined {
  if (action.threadId) {
    const byChild = children.find((th) => th.id === action.threadId)
    if (byChild) return byChild
    const byTop = threads.find((th) => th.id === action.threadId)
    if (byTop) return byTop
  }
  if (action.taskId) {
    const byChildTask = children.find((th) => th.delegation?.task_id === action.taskId)
    if (byChildTask) return byChildTask
    const byTopTask = threads.find((th) => th.delegation?.task_id === action.taskId)
    if (byTopTask) return byTopTask
  }
  if (action.operationId) {
    const byChildOp = children.find((th) => th.delegation?.operation_id === action.operationId)
    if (byChildOp) return byChildOp
    const byTopOp = threads.find((th) => th.delegation?.operation_id === action.operationId)
    if (byTopOp) return byTopOp
  }
  if (action.action === 'started' && action.title) {
    const wanted = normalizedTitle(action.title)
    if (wanted) {
      const matches = children.filter((th) => normalizedTitle(th.title) === wanted)
      if (matches.length > 0) {
        return matches.sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))[0]
      }
    }
  }
  return undefined
}
