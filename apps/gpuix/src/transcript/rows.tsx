import { WorkingGlyph } from '../kit/Working.tsx'
import { useControls } from '../kit/controls.ts'
import { nativeLaunchState } from '../subagents/nativeLaunch.ts'
import { ProviderMark } from '../ui.tsx'
import { WorkWindow } from './WorkWindow.tsx'
import { getState, usePaneId, type StateThread } from '../state.ts'
import { getNav } from '../nav/store.ts'
import { PanelPresence, PanelEnter } from '../requests/Panel.tsx'
import { HarnessMarks } from '../subagents/HarnessMarks.tsx'
import { LaunchMember, PinRow } from '../subagents/Launch.tsx'
import { AgentItemCard } from '../coordinator/AgentItem.tsx'
import { SentToRow } from './Messages.tsx'
import { openThread } from '../nav/history.ts'
import { pickRecordText, pickRequestInput } from '../../../../packages/koko-client/src/pickRequest.ts'
import { secretRequestInput, secretOutcomeLine, secretPartsText } from '../../../../packages/koko-client/src/secretRequest.ts'
import { provisionCardInput, provisionRecordText } from '../../../../packages/koko-client/src/provision.ts'
import { answerRowText, visualAnswerInput } from '../../../../packages/koko-client/src/visualAnswer.ts'
import { coordinatorCardLine, cardPartsText } from '../../../../packages/koko-client/src/coordinatorCards.ts'
import { recordText, requestRecord, submittedAnswers } from '../../../../packages/koko-client/src/requestCards.ts'
import { approvalEndLabel } from '../../../../packages/koko-client/src/approvalOutcome.ts'
import { RequestRecordRow } from './RequestRecord.tsx'
import { SignInChip } from './SignInChip.tsx'
import { ForkOpen } from './ForkNotice.tsx'
import { HookNotice } from './HookNotice.tsx'
import { AccountNoticeRow } from './AccountNotice.tsx'
import { HarnessCompactionRow, noticeCompaction } from './Compaction.tsx'
import { accountNotice } from '../../../../packages/koko-client/src/accountNotices.ts'
import { harnessSwitchDetails, harnessSwitchNotice, type HarnessSwitchNotice } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import { HistoryRow } from './HistoryBlock.tsx'
import { forkNotice, forkNoticeText } from '../../../../packages/koko-client/src/forkMachine.ts'
import type { LoginRecipe } from '../../../../packages/koko-client/src/loginRecipes.ts'
// Work rows inside a turn (`views/Transcript.tsx` WorkRows → ToolRow/WorkRow):
// tool calls with their expandable result, the work between two pieces of
// narration folded into one summary row (`chunkRuns`, `WorkRun.tsx`), nested child calls
// (`buildWorkHierarchy`), reasoning, approvals, notices, runtime tasks, and
// compact subagent and delegation groups. Labels and icons come from the
// desktop's own helpers.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { shellWriteContent, toolLine, toolVisualKind, type ToolVisualKind } from '../../../../packages/koko-client/src/toolActivity.ts'
import { toolDiff, toolLineCounts, type LineCounts } from '../../../../packages/koko-client/src/toolDiff.ts'
import { toolPreview, rawToolOutput } from '../../../../packages/koko-client/src/toolPreview.ts'
import { numberedSource, previewText, previewTitle } from '../../../../packages/koko-client/src/toolPreviewDisplay.ts'
import { ToolPreviewBody } from './ToolPreviewBody.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Button } from '../kit/Button.tsx'
import { DiffChunk } from './DiffChunk.tsx'
import { toolSurface, surfaceHasOutputText, surfaceOutputText, type ToolSurface } from '../../../../packages/koko-client/src/toolSurface.ts'
import { hasOutputText, outputText } from '../shared/lib/format.ts'
import { responseImages } from '../../../../packages/koko-client/src/responseImages.ts'
import { agentItemWriteResult, agentItemLabel, agentItemResultText, agentItemTool, parseAgentItemResult } from '../../../../packages/koko-client/src/agentItemTools.ts'
import { chunkKey, chunkRuns, isAgentLaunchBlock, isDelegationLaunchBlock, type WorkChunk } from '../shared/lib/workChunks.ts'
import { RUN_ANCHOR, RUN_TICK_END, WorkRunRow } from './WorkRun.tsx'
import { orchestrationLabel, orchestrationTool, parseDelegateInput, parseDelegateResult, parseSendInput } from '../../../../packages/koko-client/src/orchestrationTools.ts'
import { isPreviewOpenTool, previewToolLabel } from '../../../../packages/koko-client/src/previewTool.ts'
import { browserConsent, browserTool, browserToolLabel } from '../../../../packages/koko-client/src/browserTools.ts'
import { record, computerConsent, connectorApproval, isUserInput, notesTasksConsent } from '../../../../packages/koko-client/src/userInput.ts'
import { shouldRevealLiveText, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { findSubagentFor, subagentCounts, subagentGroupDefaultOpen, subagentGroupTitle, subagentStatusSegments, type SubagentPhase } from '../../../../packages/koko-client/src/subagents.ts'
import { findDelegationChild, launchCounts, launchGroupDefaultOpen, launchGroupTitle, launchState } from '../../../../packages/koko-client/src/delegations.ts'
import type { ApprovalDecision, ApprovalRequest, JsonValue, RequestAnswerer, RuntimeTask, Thread, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { TOOL_RESULT_CHAR_LIMIT, TOOL_RESULT_LINE_LIMIT } from '../shared/lib/toolResultText.ts'
import { BoundedMarkdown, TextDetail } from './markdown.tsx'
import { Icon, ICONS } from '../icons.tsx'
import { useLoaderSecond } from '../MatrixLoader.tsx'
import { isRetryNotice, retryNoticeText, retryRemainingMs } from '../../../../packages/koko-client/src/retryNotice.ts'
import { SuccessCheck } from '../motion/SuccessCheck.tsx'
import { FONT_UI } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import { ThreadImage } from './ThreadImage.tsx'
import { MidTurnMessage } from './bubble.tsx'
import { cachedMarkdownTheme, Chevron, CODE, destructive, fg, muted, Para, ROW_LINE, RowIcon, TEXT } from './kit.tsx'
import { Collapse, Rise } from '../motion/kit.tsx'
import { markTreeOpen, TICK_GAP, TreeBox, TreeGroup, TreeItem, TreeLines, useTreeSlot, type Joint, type TreeShape } from '../tree/Tree.tsx'
import { useLoopVisibility } from '../native/loop-visibility.ts'
import { Shimmer, SwapOnChange, useFresh, useSmoothText, useStreamEffects } from './motion.tsx'
import { copyText, hydrateToolOutput, useSavedDisclosure, useRowState, usePacedAssistant, type ToolBlock } from './store.ts'
import { useFindMark, useFindTarget, useOpenForFind, type FindHighlight } from '../find/mark.ts'
import { matchesWork, useTranscriptDensity, visibleChunks, visibleMembers } from './density.ts'
import { useFind } from '../find/store.ts'
import { matchesBefore, nthMatch } from '../find/model.ts'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { messageMenuHandlers, noteQuoteMouseUp } from './quoteSelection.ts'
import { A } from '../motion/actionGlyphs.ts'

export interface RowContext {
  threadId: ThreadId
  /** The turn is still running: a retry notice counts down instead of keeping its settled words. */
  running?: boolean
  inlineItemIds?: ReadonlySet<string>
  tasksByToolCall: ReadonlyMap<string, RuntimeTask>
  childrenByParent: ReadonlyMap<string, ToolBlock[]>
  /** Subagent and delegated threads this thread launched (`threads.list { parent_thread_id }`). */
  children: readonly Thread[]
  /** Tool rows (by call id) that get the "Sign in to …" chip: the turn's latest signed-out failure of each CLI. */
  signIn?: ReadonlyMap<string, LoginRecipe>
}

export function useFindInWork(blocks: readonly Block[] | null, ctx: RowContext) {
  return useFind(session => {
    const target = session?.target
    return target && blocks?.some(block => matchesWork(block, target.seq, ctx.childrenByParent)) ? target.generation : 0
  })
}

export function useToolChildren(block: ToolBlock, ctx: RowContext) {
  const children = ctx.childrenByParent.get(block.call.id)
  const nestedTarget = useFindInWork(children ?? null, ctx)
  const density = useTranscriptDensity()
  const nested = useMemo(() => {
    if (!children) return []
    return nestedTarget || density === 'all' ? children : visibleMembers(children, density, null, ctx.childrenByParent)
  }, [children, nestedTarget, density, ctx.childrenByParent])
  return { children: nested, nestedTarget }
}

/** The child thread a launch started: a subagent by its task or call
 *  (`findSubagentFor`), a delegation by its result or operation id. */
export function launchThread(block: Block, ctx: RowContext): Thread | undefined {
  if (block.kind === 'runtime_task') return findSubagentFor(ctx.children, { toolCallId: block.task.tool_call_id, taskId: block.task.id })
  if (block.kind !== 'tool') return undefined
  if (isDelegationLaunchBlock(block)) {
    const operationId = block.isError ? null : parseDelegateInput(block.call.input).operationId
    return findDelegationChild(ctx.children, parseDelegateResult(block.output), operationId)
  }
  return findSubagentFor(ctx.children, { toolCallId: block.call.id, taskId: ctx.tasksByToolCall.get(block.call.id)?.id })
}

// ---- labels and icons (Transcript.tsx workIcon / workLabel / surfaceLabel) ----

export function workIcon(kind: ToolVisualKind | 'other', isError: boolean): string {
  if (isError && !['github', 'web', 'mcp', 'skill', 'computer', 'note', 'task'].includes(kind)) return T.alert
  switch (kind) {
    case 'note': return T.note
    case 'task': return T.listChecks
    case 'message': return T.chatBubble
    case 'github': return T.github
    case 'web': return T.globe
    case 'browser': return T.agentBrowser
    case 'mcp': return T.mcp
    case 'computer': return T.laptop
    case 'skill': return T.skill
    case 'command': return T.terminal
    case 'edit':
    case 'write': return T.pencil
    case 'delete': return T.trash
    case 'move': return T.arrowRight
    case 'read':
    case 'search':
    case 'list': return T.search
    case 'fetch': return T.globe
    case 'image': return T.eye
    case 'delegate': return T.robot
    default: return T.hammer
  }
}

function workLabel({ verb, detail, kind }: ReturnType<typeof toolLine>, name: string, complete: boolean, isError = false): string {
  if (isError) {
    if (kind === 'other') return detail ? `Failed to use ${detail}` : 'Tool call failed'
    const action =
      kind === 'command' ? 'run a command'
        : kind === 'read' ? 'read'
          : kind === 'search' ? 'search'
            : kind === 'list' ? 'list'
              : kind === 'write' ? 'write'
                : kind === 'edit' ? 'edit'
                  : kind === 'delete' ? 'delete'
                    : kind === 'move' ? 'move'
                  : kind === 'fetch' ? 'fetch'
                    : kind === 'delegate' ? 'delegate'
                      : 'use the tool'
    return detail ? `Failed to ${action} ${detail}` : `Failed to ${action}`
  }
  if (kind === 'command' && !detail) return complete ? 'Ran a command' : 'Running a command'
  if (kind === 'read' && !detail) return complete ? 'Read a file' : 'Reading a file'
  if (detail) return `${verb} ${detail}`
  return verb === name ? `Used ${name}` : verb
}

function surfaceLabel(surface: ToolSurface, input: JsonValue, complete: boolean, isError: boolean): string {
  const rawTitle = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).title : undefined
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  const target = surface.app ?? (surface.kind === 'browser' ? 'the browser' : 'your computer')
  if (isError) return title ? `Failed to ${title.charAt(0).toLowerCase()}${title.slice(1)}` : `Failed to use ${target}`
  if (title) return title
  const app = surface.app
  switch (surface.kokoTool) {
    case 'apps': return complete ? 'Listed open windows' : 'Listing open windows'
    case 'launch': return complete ? `Opened ${app ?? 'an app'}` : `Opening ${app ?? 'an app'}`
    case 'observe': return complete ? `Read ${app ?? 'an app window'}` : `Reading ${app ?? 'an app window'}`
    case 'screenshot': return complete ? (app ? `Took a screenshot of ${app}` : 'Took a screenshot') : app ? `Taking a screenshot of ${app}` : 'Taking a screenshot'
    case 'help': return complete ? 'Read computer use help' : 'Reading computer use help'
    case 'note': return complete ? 'Saved an app note' : 'Saving an app note'
  }
  return complete ? `Used ${target}` : `Using ${target}`
}

export function approvalRowText(approval: ApprovalRequest, decision: ApprovalDecision | null, live = true, auto = false): string {
  if (auto) return `Allowed by Full access, ${approval.summary || approval.tool_name}`
  const secret = secretRequestInput(approval)
  if (secret) return secretPartsText(secretOutcomeLine(secret, decision, live))
  const provision = provisionCardInput(approval)
  if (provision) return provisionRecordText(provision, decision)
  const asked = visualAnswerInput(approval)
  if (asked) return answerRowText(asked.title, decision)
  const pick = pickRequestInput(approval)
  if (pick) return pickRecordText(pick, decision, live)
  // The daemon resolves every card when its turn ends, so a card with no decision is still waiting.
  const record = requestRecord(approval, decision, true)
  if (record) return recordText(record)
  const coordinator = coordinatorCardLine(approval, decision, live)
  if (coordinator) return cardPartsText(coordinator)
  const ended = approvalEndLabel(decision)
  const connector = connectorApproval(approval)
  if (connector) {
    const target = connector.app ? `${connector.connector} to use ${connector.app}` : connector.connector
    return ended ? `${ended} ${target}` : decision ? (decision.decision === 'deny' ? `Declined ${target}` : `Allowed ${target}`) : `Waiting to allow ${target}`
  }
  const computer = computerConsent(approval)
  if (computer) {
    const target = computer.foreground ? `foreground control of ${computer.app}` : `control of ${computer.app}`
    return ended ? `${ended} ${target}` : decision ? (decision.decision === 'deny' ? `Declined ${target}` : `Allowed ${target}`) : `Waiting to allow ${target}`
  }
  const browser = browserConsent(approval)
  if (browser) {
    if (browser.ask === 'hand_over') return ended ? `${ended} your turn in the browser` : decision ? (decision.decision === 'deny' ? 'Left the browser to the agent' : 'Took over the browser') : 'Waiting for you to take over the browser'
    const target = browser.ask === 'site' ? `opening ${browser.site ?? 'pages on this computer'}` : `“${browser.action}”${browser.site ? ` on ${browser.site}` : ''}`
    return ended ? `${ended} ${target}` : decision ? (decision.decision === 'deny' ? `Declined ${target}` : `Allowed ${target}`) : `Waiting to allow ${target}`
  }
  if (isUserInput(approval)) return ended ? `${ended} input request` : decision ? (decision.decision === 'deny' ? 'Input request declined' : 'Answers submitted') : 'Waiting for your input'
  const notesTasks = notesTasksConsent(approval)
  if (notesTasks && notesTasks.summary)
    return ended ? `${ended} ${notesTasks.summary}` : `${decision ? (decision.decision === 'deny' ? 'Declined: ' : 'Allowed: ') : 'Waiting to allow: '}${notesTasks.summary}`
  return ended ? `${ended} ${approval.summary || approval.tool_name}` : `${decision ? (decision.decision === 'deny' ? 'Declined ' : 'Approved ') : 'Waiting to approve '}${approval.summary || approval.tool_name}`
}

export const isTaskActive = (task: RuntimeTask) => task.status === 'pending' || task.status === 'running' || task.status === 'waiting' || task.status === 'stopping'

// ---- row lists ----

/** Rows for a block list. `compact` folds the work between narration into runs and launches into groups
 *  (`chunkRuns`); nested activity lists every row. */
export const WorkRows = memo(function WorkRows({
  blocks,
  ctx,
  tone = 'muted',
  liveTextId = null,
  liveThinkingId = null,
  compact = false,
  waiting = false,
}: {
  blocks: readonly Block[]
  ctx: RowContext
  tone?: 'bright' | 'muted'
  liveTextId?: string | null
  liveThinkingId?: string | null
  compact?: boolean
  /** A live turn with nothing in flight: a trailing run says "thinking" (`Turn` drops its own "Thinking" row). */
  waiting?: boolean
}) {
  // A streamed event re-chunks the turn; runs whose members did not change keep their chunk object, so their memoized
  // rows skip the render (only the run that grew, or whose call settled, recounts its summary).
  const saved = useSavedDisclosure()
  const previous = useRef(new Map<string, WorkChunk>())
  const allChunks = useMemo<WorkChunk[]>(() => {
    if (!compact) return blocks.map((block) => ({ kind: 'single', block }))
    const next = chunkRuns(blocks, ctx.tasksByToolCall).map((chunk) => {
      if (chunk.kind === 'single') return chunk
      const old = previous.current.get(chunkKey(chunk))
      return old && old.kind === chunk.kind && old.blocks.length === chunk.blocks.length && old.blocks.every((block, i) => block === chunk.blocks[i]) ? old : chunk
    })
    previous.current = new Map(next.flatMap((chunk) => (chunk.kind === 'single' ? [] : [[chunkKey(chunk), chunk] as const])))
    return next
  }, [blocks, ctx.tasksByToolCall, compact])
  const density = useTranscriptDensity()
  const targetSeq = useFind(session => session?.target?.seq)
  const chunks = useMemo(() => visibleChunks(allChunks, density, liveThinkingId, targetSeq, ctx.childrenByParent), [allChunks, density, liveThinkingId, targetSeq, ctx.childrenByParent])
  // Inside a disclosure (`TreeGroup`) every row hangs from the parent's stem; outside one `TreeItem` adds nothing.
  const places = useMemo(() => {
    const list = chunks.map((chunk, i) => {
      // A combined thought and message already has a branch for its reasoning in the preceding run.
      const prior = chunks[i - 1]
      const textOnly = chunk.kind === 'single' && prior?.kind === 'run' && prior.blocks.at(-1) === chunk.block
      return { ...treePlace(chunk, textOnly), textOnly }
    })
    let lastNode = list.length - 1
    while (lastNode >= 0 && list[lastNode]!.joint === 'pass') lastNode--
    return list.map((place, i) => ({ ...place, last: i >= lastNode }))
  }, [chunks])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 2 }}>
      <WorkWindow count={chunks.length} gap={2} pageSize={4} rowKey={i => chunkKey(chunks[i]!)} matches={(i, seq) => {
        const chunk = chunks[i]!
        return chunk.kind === 'single' ? matchesWork(chunk.block, seq, ctx.childrenByParent) : chunk.blocks.some(b => matchesWork(b, seq, ctx.childrenByParent))
      }} estimate={i => {
        const chunk = chunks[i]!
        if (chunk.kind !== 'run' && chunk.kind !== 'tools') return 26
        if (!saved(chunkKey(chunk))) return 26
        return 28 + chunk.blocks.reduce((h, b) => h + 26 + (saved('tool:' + b.id) ? 110 : 0), 0)
      }}>
        {i => {
          const chunk = chunks[i]!
          return (
            <TreeItem key={chunk.kind === 'single' ? chunk.block.id : chunkKey(chunk)} index={i} count={chunks.length} {...places[i]!}>
              {chunk.kind === 'single' ? (
                <WorkRow
                  block={chunk.block}
                  ctx={ctx}
                  tone={tone}
                  live={chunk.block.kind === 'assistant' && chunk.block.id === liveTextId}
                  thinking={chunk.block.kind === 'assistant' && chunk.block.id === liveThinkingId}
                  textOnly={places[i]!.textOnly}
                />
              ) : chunk.kind === 'run' || chunk.kind === 'tools' ? (
                // Streaming reasoning is always a run's last member: only that run hears about it.
                <WorkRunRow blocks={chunk.blocks} ctx={ctx} liveThinkingId={chunk.blocks.at(-1)?.id === liveThinkingId ? liveThinkingId : null} waiting={waiting && i === chunks.length - 1} />
              ) : (
                <LaunchGroupRow kind={chunk.kind} blocks={chunk.blocks} ctx={ctx} />
              )}
            </TreeItem>
          )
        }}
      </WorkWindow>
    </div>
  )
})

/** Where a work row meets its group's stem: the y of its icon's centre and the x its tick stops at (3px short of the
 *  icon). Prose, images and mid-turn messages are not steps, so the stem runs past them (`pass`); a reasoning block
 *  is a step through its "Thought" row. */
function treePlace(chunk: WorkChunk, textOnly: boolean): { joint: Joint; anchor: number; tickEnd?: number } {
  if (chunk.kind === 'run' || chunk.kind === 'tools') return { joint: 'node', anchor: RUN_ANCHOR, tickEnd: RUN_TICK_END }
  // `LaunchGroupRow`: 6px padding, then a 36px header around its 24px badge (its 4px margins sit outside the box).
  if (chunk.kind !== 'single') return { joint: 'node', anchor: 24, tickEnd: -TICK_GAP }
  const block = chunk.block
  switch (block.kind) {
    case 'assistant':
      return !textOnly && block.thinking.trim() ? { joint: 'node', anchor: 16, tickEnd: 2 - TICK_GAP } : { joint: 'pass', anchor: 16 }
    case 'image':
    case 'user':
      return { joint: 'pass', anchor: 16 }
    case 'notice':
      // A compaction row centres its icon on its 24px line (`Compaction.tsx`); other notices top-align theirs.
      return { joint: 'node', anchor: noticeCompaction(block) ? 16 : 14, tickEnd: 2 - TICK_GAP }
    case 'approval':
      return { joint: 'node', anchor: 16, tickEnd: 2 - TICK_GAP }
    case 'tool':
      // `SentToRow`: a 14px icon at the left edge of a 28px line under 4px of padding.
      if (orchestrationTool(block.call.name) === 'thread_send' && parseSendInput(block.call.input).threadId) return { joint: 'node', anchor: 18, tickEnd: -TICK_GAP }
      return { joint: 'node', anchor: 16 }
    default:
      return { joint: 'node', anchor: 16 }
  }
}

/** The stem leaving below a 16px row icon when its group is open (`RowLine`, the "Worked for" header): 3px under the glyph. */
export const HEADER_STEM: TreeShape = { anchor: 12, below: { x: 8, from: 19 + TICK_GAP, to: ROW_LINE } }
/** A group's children sit 22px in; their stem is the parent icon's centre line and ticks stop 3px short of their own icons. */
export const GROUP_TREE = { x: 8 - 22, tickEnd: 1 - TICK_GAP } as const

/** Muted label that brightens on hover, like `TONE`. */
/** The generic approval's `IconSwap`: the working glyph, then `<CheckIcon className="t-success" />` once answered. The check
 *  plays only when the answer arrives while the row is mounted (a row first rendered answered shows it at rest). */
function ApprovalStatus({ decided, color }: { decided: boolean; color: string }) {
  const [answeredAtMount] = useState(decided)
  return (
    <SwapOnChange kind="icon" active={decided ? 'done' : 'waiting'} style={{ flexShrink: 0 }}>
      <div style={{ display: 'flex', width: 20, height: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {decided ? <SuccessCheck size={16} color={color} play={!answeredAtMount} /> : <WorkingGlyph size={16} />}
      </div>
    </SwapOnChange>
  )
}

function ToneLabel({ children, color, shimmer = false }: { children: string; color?: string; shimmer?: boolean }) {
  const t = useTheme()
  if (shimmer) return <Shimmer text={children} color={color ?? muted(t)} />
  return (
    <Label color={color ?? muted(t)} lineHeight={ROW_LINE} truncate style={{ flexGrow: 1, hover: { color: t.text } }}>
      {children}
    </Label>
  )
}

/** The clickable line every disclosure row uses: 16px icon, label, chevron. */
function RowLine({
  icon,
  iconColor,
  label,
  labelColor,
  shimmer,
  chevron,
  trailing,
  ariaLabel,
  onClick,
  testId,
  stem = false,
  highlight,
  markRef,
}: {
  icon: React.ReactNode
  iconColor?: string
  label: string
  labelColor?: string
  shimmer?: boolean
  chevron?: 'open' | 'closed' | 'forward'
  trailing?: React.ReactNode
  /** Full row text for assistive tech when the visible label truncates. */
  ariaLabel?: string
  onClick?: () => void
  testId?: string
  /** Its children are open below: the tree's stem starts under the icon. */
  stem?: boolean
  /** The active find match is in this line (a tool's input). */
  highlight?: FindHighlight
  markRef?: (node: PublicInstance | null) => void
}) {
  const t = useTheme()
  return (
    <div
      ref={markRef}
      highlight={highlight}
      testId={testId}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={onClick ? (ariaLabel ?? label) : undefined}
      aria-expanded={chevron === 'open' ? true : chevron === 'closed' ? false : undefined}
      onClick={onClick}
      onKeyDown={onClick ? (e) => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          onClick()
        }
      } : undefined}
      style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, cursor: onClick ? 'pointer' : 'default' }}
    >
      {stem && <TreeLines shape={HEADER_STEM} />}
      {typeof icon === 'string' ? <RowIcon source={icon} color={iconColor ?? muted(t)} /> : icon}
      <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <ToneLabel color={labelColor} shimmer={shimmer}>{label}</ToneLabel>
      </div>
      {trailing}
      {chevron === 'forward' ? (
        <Icon source={T.chevronRight} size={14} color={muted(t, 0.55)} />
      ) : chevron ? (
        <Chevron open={chevron === 'open'} color={muted(t, 0.7)} />
      ) : null}
    </div>
  )
}

/** A notice's words. A retry counts down once a second while its turn runs, on one clipped line. */
function NoticeText({ block, running }: { block: Extract<Block, { kind: 'notice' }>; running?: boolean }) {
  const t = useTheme()
  const retry = isRetryNotice(block.data)
  const remaining = retry ? retryRemainingMs(block, Date.now(), !!running) : null
  useLoaderSecond(remaining !== null && remaining > 0)
  const color = block.level === 'error' ? t.red : muted(t)
  if (!retry) return <Para color={color} lineHeight={ROW_LINE} selectable style={{ flexGrow: 1 }}>{block.text}</Para>
  return (
    <Label color={color} lineHeight={ROW_LINE} truncate style={{ flexGrow: 1 }}>
      {retryNoticeText(block, Date.now(), !!running)}
    </Label>
  )
}

export const WorkRow = memo(function WorkRow({
  block,
  ctx,
  tone = 'muted',
  live = false,
  thinking = false,
  textOnly = false,
}: {
  block: Block
  ctx: RowContext
  tone?: 'bright' | 'muted'
  live?: boolean
  thinking?: boolean
  /** An assistant block whose reasoning is shown in the run above it. */
  textOnly?: boolean
}) {
  const t = useTheme()
  const tree = useTreeSlot()
  switch (block.kind) {
    case 'tool':
      return <ToolRow block={block} ctx={ctx} />
    case 'image':
      return <TreeBox><ThreadImage threadId={ctx.threadId} source={block.source} alt="Agent image" at={block.at} /></TreeBox>
    case 'assistant':
      return <AssistantWorkRow block={block} tone={tone} live={live} thinkingLive={thinking} textOnly={textOnly} threadId={ctx.threadId} />
    case 'runtime_task':
      return <RuntimeTaskRow task={block.task} thread={block.task.kind === 'agent' ? launchThread(block, ctx) : undefined} />
    case 'approval': {
      // An undecided card is waiting: the daemon resolves it when the turn ends.
      const record = block.auto ? null : requestRecord(block.approval, block.decision, true, undefined, block.answeredBy && answererNow(block.answeredBy))
      if (record) return (
        <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', alignItems: 'center', paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
          <RequestRecordRow approval={block.approval} decision={block.decision} record={record} />
          {tree.lines}
        </div>
      )
      const text = approvalRowText(block.approval, block.decision, live, block.auto)
      const denied = block.decision?.decision === 'deny'
      const color = denied ? destructive(t, 0.85) : block.decision ? fg(t, 0.8) : muted(t)
      const secret = secretRequestInput(block.approval)
      const coordinator = coordinatorCardLine(block.approval, block.decision, live)
      const userInput = isUserInput(block.approval)
      if (userInput && !block.auto && block.decision?.decision === 'submit') {
        const replies = submittedAnswers(block.approval, block.decision)
        if (replies.length) return <SubmittedAnswersRow id={block.approval.id} text={text} replies={replies} tree={tree} />
      }
      const icon = secret || coordinator ? <RowIcon box={20} size={16} source={block.decision?.decision === 'submit' || block.decision?.decision === 'allow_once' ? T.check : secret ? T.key : T.note} color={block.decision?.decision === 'submit' ? t.green : muted(t)} /> : userInput ? (
        <RowIcon box={20} size={16} source={!block.decision ? T.question : denied ? T.alert : T.checkSquare} color={denied ? destructive(t, 0.85) : block.decision ? fg(t, 0.75) : muted(t)} />
      ) : null
      return (
        <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 8, paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
          {/* `IconSwap` loader → check once the request is answered. */}
          {icon ?? <ApprovalStatus decided={!!block.decision} color={fg(t, 0.75)} />}
          <Label color={color} lineHeight={ROW_LINE} truncate>
            {text}
          </Label>
          {tree.lines}
        </div>
      )
    }
    case 'notice': {
      if (block.hooks) return <HookNotice title={block.text} hooks={block.hooks} />
      const switched = harnessSwitchNotice(block.data)
      if (switched) return <HarnessSwitchRow blockId={block.id} text={block.text} notice={switched} rise={tree.rise} lines={tree.lines} />
      const account = accountNotice(block.data)
      if (account) return <AccountNoticeRow threadId={ctx.threadId} text={block.text} notice={account} />
      const compaction = noticeCompaction(block)
      if (compaction) return <HarnessCompactionRow block={block} compaction={compaction} running={ctx.running} />
      // A fork notice ("Forked to satyamas") offers the new thread beside its words.
      const fork = block.data ? forkNotice(block.data) : null
      const open = fork?.threadId ? fork : null
      return (
        <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', alignItems: 'flex-start', gap: 8, paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
          <RowIcon box={20} size={16} source={T.alert} color={block.level === 'error' ? t.red : muted(t)} />
          {fork ? (
            <Para color={block.level === 'error' ? t.red : muted(t)} lineHeight={ROW_LINE} selectable style={{ flexGrow: 1 }}>
              {forkNoticeText(fork, block.text)}
            </Para>
          ) : (
            <NoticeText block={block} running={ctx.running} />
          )}
          {open && <div style={{ display: 'flex', alignItems: 'center', height: ROW_LINE }}><ForkOpen machineId={open.machineId} threadId={open.threadId!} machineName={open.machineName} /></div>}
          {tree.lines}
        </div>
      )
    }
    case 'history':
      return <HistoryRow block={block} />
    case 'user':
      // A message sent mid-turn sits between work rows with a bubble's breathing room.
      return <MidTurnMessage steered={block.steered} parts={block.message.parts} at={block.at} seq={block.seq} id={block.id} pinThreadId={ctx.threadId} threadId={ctx.threadId} />
    default:
      return null
  }
})

function SubmittedAnswersRow({ id, text, replies, tree }: { id: string; text: string; replies: ReturnType<typeof submittedAnswers>; tree: ReturnType<typeof useTreeSlot> }) {
  const t = useTheme()
  const [open, setOpen] = useRowState(`answers:${id}`, false)
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      <div
        testId="submitted-answers-toggle"
        role="button"
        tabIndex={0}
        aria-label={text}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen(!open) }}
        style={{ display: 'flex', alignSelf: 'flex-start', alignItems: 'center', gap: 8, cursor: 'pointer', borderRadius: 6, paddingRight: 4, hover: { backgroundColor: t.hover } }}
      >
        <RowIcon box={20} size={16} source={T.checkSquare} color={fg(t, 0.75)} />
        <Label color={fg(t, 0.8)} lineHeight={ROW_LINE}>{text}</Label>
        <Chevron open={open} size={12} color={muted(t, 0.7)} />
      </div>
      <Collapse open={open} testId="submitted-answers-panel">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginLeft: 28, marginTop: 6, minWidth: 0 }}>
          {replies.map(({ question, answer }, i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <BoundedMarkdown text={question} tone="muted" />
              <Para color={t.text} size={13} lineHeight={19} selectable>{answer}</Para>
            </div>
          ))}
        </div>
      </Collapse>
      {tree.lines}
    </div>
  )
}

/** A harness switch record (#218): one line naming both harnesses, expanding to the handoff summary and carried facts. */
function HarnessSwitchRow({ blockId, text, notice, rise, lines }: { blockId: string; text: string; notice: HarnessSwitchNotice; rise: ReturnType<typeof useTreeSlot>['rise']; lines: React.ReactNode }) {
  const t = useTheme()
  const [open, setOpen] = useRowState(`harness-switch:${blockId}`, false)
  return (
    <div paintTransform={rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      <div
        testId="harness-switch-toggle"
        role="button"
        tabIndex={0}
        aria-label={text}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen(!open) }}
        style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0, cursor: 'pointer', borderRadius: 7, paddingLeft: 2, paddingRight: 2, hover: { backgroundColor: t.hover } }}
      >
        <RowIcon box={20} size={16} source={T.alert} color={muted(t)} />
        <Para color={muted(t)} lineHeight={ROW_LINE} selectable style={{ flexGrow: 1 }}>{text}</Para>
        <Chevron open={open} size={12} color={muted(t, 0.7)} />
      </div>
      <Collapse open={open} testId="harness-switch-panel">
        <div style={{ marginLeft: 28, marginTop: 6, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: t.border }}>
          <BoundedMarkdown text={harnessSwitchDetails(notice)} tone="muted" />
        </div>
      </Collapse>
      {lines}
    </div>
  )
}

// ---- tool rows ----

/** What a tool row shows: its activity, glyph, surface, Koko item, screenshots and label, and whether it has output. */
export function toolView(block: ToolBlock, active: boolean) {
  const complete = block.complete && !active
  const activity = toolLine(block.call, complete)
  const visual = toolVisualKind(block.call, activity)
  const surface = toolSurface(block.call, block.output)
  const item = agentItemTool(block.call.name)
  const orchestration = orchestrationTool(block.call.name)
  const itemResult = item && block.complete && !block.isError ? parseAgentItemResult(block.output) : null
  const screenshots = surface?.screenshots ?? responseImages(block.output).map((image) => image.source)
  const hasText = surface ? surfaceHasOutputText(block.output) : hasOutputText(block.output, block.stream)
  // A call that never returned is not a failure: keep the plain verb here.
  // Rows render "Result unknown" as a trailing label that never truncates,
  // so a long command cannot ellipsize the mark away.
  const labelError = block.isError && !block.resultUnknown
  const label = isPreviewOpenTool(block.call.name)
    ? previewToolLabel(block.call.input, complete, labelError)
    : orchestration
      ? orchestrationLabel(orchestration, complete, labelError)
      : item
        ? agentItemLabel(item, block.call.input, itemResult, complete, labelError)
        : browserTool(block.call.name)
          ? browserToolLabel(block.call, block.output, complete, labelError)
        : surface
          ? surfaceLabel(surface, block.call.input, complete, labelError)
          : workLabel(activity, block.call.name, complete, labelError)
  const succeeded = block.complete && !block.isError && !block.resultUnknown && !surface && !item
  const hasOutput = hasText || screenshots.length > 0 || !!block.outputOmitted || !!block.streamOmitted ||
    (complete && activity.kind === 'command' && block.output != null) ||
    (succeeded && !!toolDiff(activity.kind, block.call.input, block.output))
  const counts = succeeded ? toolLineCounts(block.call, block.output, activity.kind) : null
  return { activity, visual, surface, item, itemResult, screenshots, label, hasOutput, counts }
}

export function EditCounts({ counts }: { counts: LineCounts }) {
  const t = useTheme()
  if (!counts.additions && !counts.deletions) return null
  return (
    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
      {counts.additions > 0 && <Label color={t.v('--color-decoration-added')} size={12} lineHeight={ROW_LINE}>{'+' + counts.additions}</Label>}
      {counts.deletions > 0 && <Label color={t.v('--color-decoration-deleted')} size={12} lineHeight={ROW_LINE}>{'−' + counts.deletions}</Label>}
    </div>
  )
}

const ToolRow = memo(function ToolRow({ block, ctx }: { block: ToolBlock; ctx: RowContext }) {
  const t = useTheme()
  const [open, setOpen] = useRowState(`tool:${block.id}`, false)
  const task = ctx.tasksByToolCall.get(block.call.id)
  const active = !!task && isTaskActive(task)
  const view = useMemo(() => toolView(block, active), [block, active])
  const { children, nestedTarget } = useToolChildren(block, ctx)
  // A launch whose child thread is known opens it (`SubagentLaunchRow`, `DelegationLaunchRow`).
  const child = isAgentLaunchBlock(block, task) || isDelegationLaunchBlock(block) ? launchThread(block, ctx) : undefined
  const opensActivity = isAgentLaunchBlock(block, task) || !!child
  const canExpand = !opensActivity && (children.length > 0 || view.hasOutput)
  // Find in thread: a match in this call's result, or in a call nested under it, opens it; one in its input marks the line.
  const outputTarget = useFindTarget(block.seq, 'tool_output')
  useOpenForFind(canExpand ? (outputTarget?.generation ?? nestedTarget) : 0, open, setOpen)
  const inputTarget = useFindTarget(block.seq, 'tool_input')
  const inputMark = useFindMark(inputTarget, inputTarget?.occurrence ?? null)
  const tone = block.isError && !block.resultUnknown ? destructive(t, 0.8) : muted(t)
  // Decided once on mount: only a row that just arrived plays `t-row-enter`.
  const fresh = useFresh(block.at)
  const tree = useTreeSlot()
  if (isAgentLaunchBlock(block, task) || isDelegationLaunchBlock(block)) return <TreeBox><LaunchMember block={block} thread={child} task={task} delegated={isDelegationLaunchBlock(block)} /></TreeBox>
  if (orchestrationTool(block.call.name) === 'thread_send' && parseSendInput(block.call.input).threadId) return <SentToRow block={block} threadId={ctx.threadId} />
  return (
    <Rise kind="row" play={fresh} paint={tree.rise} style={{ position: 'relative', paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      <RowLine
        testId={`tool-row-${block.call.id}`}
        highlight={inputMark.highlight}
        markRef={inputMark.ref}
        icon={workIcon(view.visual, block.isError && !block.resultUnknown)}
        iconColor={tone}
        label={view.label}
        labelColor={tone}
        shimmer={!block.complete || active}
        ariaLabel={block.resultUnknown ? `${view.label}, result unknown` : undefined}
        trailing={
          view.counts || block.resultUnknown || ctx.signIn?.get(block.call.id) || (view.surface?.app && !view.label.endsWith(view.surface.app)) ? (
            <>
              {view.counts && <EditCounts counts={view.counts} />}
              {block.resultUnknown && <Label color={muted(t)} size={12} lineHeight={ROW_LINE} style={{ flexShrink: 0 }}>Result unknown</Label>}
              {ctx.signIn?.get(block.call.id) ? (
                <SignInChip callId={block.call.id} threadId={ctx.threadId} recipe={ctx.signIn.get(block.call.id)!} />
              ) : view.surface?.app && !view.label.endsWith(view.surface.app) ? (
                <Label color={muted(t, 0.55)} size={11} style={{ flexShrink: 0 }}>
                  {view.surface.app}
                </Label>
              ) : null}
            </>
          ) : undefined
        }
        chevron={opensActivity ? 'forward' : canExpand ? (open ? 'open' : 'closed') : undefined}
        stem={open && canExpand && children.length > 0}
        onClick={child ? () => openThread(child.id, (child as StateThread).machineId) : canExpand ? () => setOpen(!open) : undefined}
      />
      {view.item?.write && agentItemWriteResult(view.itemResult) && (!ctx.inlineItemIds || ctx.inlineItemIds.has(block.call.id)) && <AgentItemCard result={agentItemWriteResult(view.itemResult)!} threadId={ctx.threadId} />}
      {canExpand && <ToolPanel block={block} ctx={ctx} view={view} open={open} nested={children} />}
      {tree.lines}
    </Rise>
  )
})

/** A tool row's disclosure: its nested calls ("Nested activity"), then its result. */
export function ToolPanel({ block, ctx, view, open, nested }: { block: ToolBlock; ctx: RowContext; view: ReturnType<typeof toolView>; open: boolean; nested: ToolBlock[] }) {
  const t = useTheme()
  // A height tween repeatedly lays out the entire transcript item, including long terminal output.
  if (!open) return null
  const label = view.activity.kind === 'delegate' ? 'Subagent activity' : 'Nested activity'
  return (
    <div testId={`tool-panel-${block.call.id}`} style={{ flexShrink: 0, minWidth: 0, paddingLeft: 22, paddingTop: 6 }}>
      {nested.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: view.hasOutput ? 10 : 0 }}>
          <Label color={muted(t, 0.45)} size={11} lineHeight={20} style={{ paddingBottom: 2 }}>
            {label}
          </Label>
          {/* The stem passes the label: the first child's slice reaches up over the panel's padding and the label. */}
          <TreeGroup {...GROUP_TREE} inset={6 + 22} gap={2} open={open}>
            <WorkRows blocks={nested} ctx={ctx} />
          </TreeGroup>
        </div>
      )}
      {view.hasOutput && (
        <div style={{ minWidth: 0 }}>
          {nested.length > 0 && (
            <Label color={muted(t, 0.45)} size={11} lineHeight={20} style={{ paddingBottom: 4 }}>
              Result
            </Label>
          )}
          <ToolResult block={block} threadId={ctx.threadId} view={view} />
        </div>
      )}
    </div>
  )
}

/** Lines a collapsed result shows: the desktop's `max-h-72` (288px) at 21px rows. */
const PREVIEW_LINES = TOOL_RESULT_LINE_LIMIT
/** Lines an expanded result mounts at most; `<code>` builds one row per line. */


function languageFor(path: string | undefined): string | undefined {
  if (!path) return undefined
  const ext = path.split('.').pop()?.toLowerCase()
  return ext && ext !== path ? ext : undefined
}

/** The part of a result its card shows: the first lines, or, for a find match past them (`at`), the lines around it. */
function resultWindow(out: string, lines: readonly string[], at: number): { preview: string; start: number; hidden: number } {
  const lineOfMatch = at >= 0 ? lineCountBefore(out, at) : 0
  const first = lineOfMatch >= PREVIEW_LINES - 4 ? Math.max(0, lineOfMatch - 8) : 0
  const shown = lines.slice(first, first + PREVIEW_LINES)
  const hidden = lines.length - shown.length
  if (!first && !(at > TOOL_RESULT_CHAR_LIMIT - 400)) return { preview: shown.join('\n').slice(0, TOOL_RESULT_CHAR_LIMIT), start: 0, hidden }
  let lineStart = 0
  for (let i = 0; i < first; i++) lineStart += lines[i]!.length + 1
  // One very long line: start a little before the match.
  const start = at - lineStart > TOOL_RESULT_CHAR_LIMIT - 400 ? at - 400 : lineStart
  const end = Math.min(start + TOOL_RESULT_CHAR_LIMIT, Math.max(lineStart + shown.join('\n').length, at + 400))
  return { preview: out.slice(start, end), start, hidden }
}
const lineCountBefore = (text: string, at: number) => { let n = 0; for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) n++; return n }

/** Keep the inline preview bounded. Copy and Expand operate on the complete selection. */
function ToolResult({ block, threadId, view: { surface, item, screenshots, activity, visual, label } }: { block: ToolBlock; threadId: ThreadId; view: ReturnType<typeof toolView> }) {
  const t = useTheme()
  const [all, setAll] = useRowState(`result:${block.id}`, false)
  const [raw, setRaw] = useRowState(`result-raw:${block.id}`, false)
  const [terminal, setTerminal] = useRowState(`result-terminal:${block.id}`, false)
  useEffect(() => {
    if (block.outputOmitted || block.streamOmitted) void hydrateToolOutput(threadId, block)
  }, [threadId, block])
  // Wait for the saved result before falling back to the edit arguments.
  const patch = useMemo(() => surface || item || !block.complete || block.isError || block.resultUnknown || block.outputOmitted
    ? null : toolDiff(activity.kind, block.call.input, block.output), [surface, item, activity.kind, block])
  const shellWrite = useMemo(() => !!patch && !!shellWriteContent(block.call.input), [patch, block.call.input])
  const target = useFindTarget(block.seq, 'tool_output')
  const diff = shellWrite && (terminal || target) ? null : patch
  const rich = useMemo(() => diff || surface || block.outputOmitted || block.streamOmitted
    ? null : toolPreview(block.call, block.output, block.stream, block.isError, block.complete), [diff, surface, block])
  const out = useMemo(() => {
    if (raw) return rawToolOutput(block.output, block.stream) || 'No output'
    if (diff) return diff
    if (surface) return surfaceOutputText(block.output)
    if (rich && !target) return previewText(rich)
    const text = outputText(block.output, block.stream)
    return item ? agentItemResultText(text) : text
  }, [diff, surface, item, block.output, block.stream, raw, rich, target])
  const structured = !raw && !target && rich && rich.kind !== 'text' && rich.kind !== 'read' ? rich : null
  const lines = useMemo(() => structured ? [] : out.replace(/\n+$/, '').split('\n'), [out, structured])
  // Find in thread: the active match in this result. Past the first lines, the card shows the lines around it instead.
  // Use the original text while finding so collapsed branches cannot hide matches.
  const query = useFind((session) => (target ? session?.searched ?? '' : ''))
  const at = target && out.trim() ? nthMatch(out, query, false, target.occurrence) : -1
  const view = useMemo(() => {
    if (!structured) return resultWindow(out, lines, at)
    // Structured cards render their own body. Only the full-output button needs a threshold.
    let pos = -1
    for (let i = 0; i < PREVIEW_LINES; i++) {
      pos = out.indexOf('\n', pos + 1)
      if (pos < 0) break
    }
    return { preview: '', start: 0, hidden: pos >= 0 && /[^\n]/.test(out.slice(pos + 1)) ? 1 : 0 }
  }, [out, lines, at, structured])
  const mark = useFindMark(at >= 0 ? target : null, at >= 0 ? matchesBefore(view.preview, query, false, at - view.start) : null, at >= 0 ? 10 + lineCountBefore(view.preview, at - view.start) * CODE.lineHeight : 0)
  if ((block.outputOmitted || block.streamOmitted) && !out.trim() && screenshots.length === 0)
    return <Para color={muted(t, 0.7)} size={13} lineHeight={19.5}>Loading the saved result.</Para>
  const { preview, hidden } = view
  const path = !raw && rich?.kind === 'read' ? rich.path : undefined
  const isDiff = !raw && (!!diff || (rich?.kind === 'text' && rich.format === 'diff' && !target))
  const numberedDiff = !!diff && typeof record(record(block.output).details).diff === 'string'
  const title = raw ? 'Raw output' : diff ? shellWrite ? 'Lines written' : 'Changes' : previewTitle(rich)
  const glyph = raw ? T.eye : isDiff ? T.changes : path ? ICONS.file : structured?.kind === 'list' ? ICONS.folder : structured?.kind === 'tests' ? T.listChecks : structured?.kind === 'command' ? T.terminal : workIcon(visual, false)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 8, minWidth: 0 }}>
      {screenshots.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {screenshots.map((source, i) => (
            <ThreadImage key={source} threadId={threadId} source={source} alt={surface?.app ? `Screenshot of ${surface.app}` : `Screenshot ${i + 1}`} />
          ))}
        </div>
      )}
      {out.trim() && (
        <div
          ref={mark.ref}
          highlight={mark.highlight}
          testId={`tool-result-${block.call.id}`}
          style={{
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 8,
            borderWidth: 1,
            borderColor: t.borderLight,
            backgroundColor: t.codeSurface,
            overflow: 'hidden',
            minWidth: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 6, paddingTop: 5, paddingBottom: 5, borderBottomWidth: 1, borderColor: t.borderLight, backgroundColor: t.surface }}>
            <Icon source={glyph} size={14} color={muted(t)} />
            <Label size={12} weight={600} color={fg(t, 0.9)} truncate style={{ flexGrow: 1, minWidth: 0 }}>{title}</Label>
            {shellWrite && !raw && !target && <Button size="sm" variant="ghost" onClick={() => setTerminal(!terminal)}>{terminal ? 'Lines written' : 'Terminal'}</Button>}
            <Button size="sm" variant="ghost" onClick={() => setRaw(!raw)}>{raw ? 'Back to preview' : 'View raw'}</Button>
            <IconButton size="sm" icon={T.copyOutput} motion="copyOutput" label="Copy output" onClick={() => copyText(out)} />
            <IconButton size="sm" icon={A.expandOutput} motion="expandOutput" label="Expand output" onClick={() => setAll(true)} />
          </div>
          {structured ? <div style={{ display: 'flex', flexDirection: 'column', padding: 12, minWidth: 0 }}>
            <ToolPreviewBody stateKey={block.id} preview={structured} threadId={threadId} commandShown={structured.kind === 'command' && label.includes(structured.command)} />
          </div> : isDiff ? <DiffChunk text={preview} wrap numbered={numberedDiff} /> : <code
            showLineNumbers={!!path && !target && rich?.kind === 'read' && rich.startLine === 1}
            code={path && !target && rich?.kind === 'read' && rich.startLine > 1
              ? numberedSource(preview, rich.startLine)
              : preview}
            path={path}
            language={path ? languageFor(path) : 'text'}
            theme={cachedMarkdownTheme(t)}
            style={{
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 10,
              paddingBottom: hidden > 0 ? 4 : 10,
              fontFamily: CODE.font,
              fontSize: CODE.size,
              lineHeight: CODE.lineHeight,
              color: block.isError ? destructive(t, 0.9) : fg(t, 0.92),
              userSelect: 'text',
            }}
          />}
          {all && <TextDetail text={out} title="Tool output" code onClose={() => setAll(false)} />}
          {(hidden > 0 || out.length > TOOL_RESULT_CHAR_LIMIT) && (
            <div
              testId="tool-result-more"
              role="button"
              tabIndex={0}
              aria-expanded={all}
              aria-label="Show full tool output"
              onClick={() => setAll(!all)}
              onKeyDown={(e) => {
                const k = e.key?.toLowerCase()
                if (k === 'enter' || k === 'space' || e.key === ' ') {
                  e.preventDefault?.()
                  setAll(!all)
                }
              }}
              style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 10, borderTopWidth: 1, borderColor: t.borderLight, cursor: 'pointer' }}
            >
              <Chevron open={all} color={muted(t, 0.7)} size={12} />
              <Label color={muted(t)} size={12} lineHeight={18} style={{ hover: { color: t.text } }}>
                Show full output
              </Label>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ---- reasoning and interim prose ----

const AssistantWorkRow = memo(function AssistantWorkRow({ block, tone, live, thinkingLive, textOnly, threadId }: { block: Extract<Block, { kind: 'assistant' }>; tone: 'bright' | 'muted'; live: boolean; thinkingLive: boolean; textOnly: boolean; threadId: ThreadId }) {
  const renderer = useGpuixRequired()
  const paneId = usePaneId()
  block = usePacedAssistant(block)
  const t = useTheme()
  const controls = useControls()
  const [open, setOpen] = useRowState(`thinking:${block.id}`, false)
  const hasThinking = !textOnly && block.thinking.trim().length > 0
  const hasText = block.text.trim().length > 0
  const showText = hasText && (!live || block.complete || shouldRevealLiveText(block.text, block.complete))
  // Only the segment receiving deltas is paced; settled prose renders whole.
  const text = useSmoothText(block.text, live && !block.complete && process.env.KOKO_SMOOTH_STREAM !== '0', block.complete)
  const caret = useLoopVisibility(live && !block.complete && showText)
  const stream = useStreamEffects(text, live && !block.complete && showText, caret.visible)
  // A "Thought" line is the step (its tick); prose after it, or prose alone, lets the stem run past.
  const head = useTreeSlot()
  const rest = useTreeSlot('rest')
  // Find in thread: a match in the reasoning opens it; either part draws the active match.
  const thoughtTarget = useFindTarget(hasThinking ? block.seq : undefined, 'reasoning')
  useOpenForFind(thoughtTarget?.generation ?? 0, open, setOpen)
  const thoughtMark = useFindMark(thoughtTarget, thoughtTarget?.occurrence ?? null)
  const textTarget = useFindTarget(showText ? block.seq : undefined, 'message')
  const textMark = useFindMark(textTarget, textTarget?.occurrence ?? null)
  const markText = textMark.ref
  const proseRef = useCallback((node: PublicInstance | null) => { caret.ref.current = node; markText?.(node) }, [caret.ref, markText])
  if (!hasThinking && !showText) return null
  const prose = hasThinking ? rest : head
  return (
    <>
      {hasThinking && (
        <div paintTransform={head.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4 }}>
          <div
            testId={`thought-${block.id}`}
            role="button"
            tabIndex={0}
            aria-expanded={open}
            aria-label={thinkingLive ? 'Thinking' : 'Thought'}
            onClick={() => setOpen(!open)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); setOpen(!open) } }}
            style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
          >
            {/* `IconSwap` spinner → brain and `TextSwap` "Thinking" → "Thought". */}
            <SwapOnChange kind="icon" active={thinkingLive ? 'live' : 'done'} style={{ flexShrink: 0 }}>
              {thinkingLive ? (
                <div style={{ display: 'flex', width: 20, height: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <WorkingGlyph size={16} color={controls.accent} />
                </div>
              ) : (
                <RowIcon box={20} size={16} source={T.brain} color={muted(t)} />
              )}
            </SwapOnChange>
            <SwapOnChange active={thinkingLive ? 'live' : 'done'} style={{ flexShrink: 1, minWidth: 0, justifyContent: 'flex-start' }}>
              {thinkingLive ? <Shimmer text="Thinking" color={muted(t)} /> : <ToneLabel>Thought</ToneLabel>}
            </SwapOnChange>
            <Chevron open={open} color={muted(t, 0.7)} />
          </div>
          <Collapse open={open}>
            {/* A column, so the text takes the row's width and wraps (desktop: `min-w-0 whitespace-pre-wrap`). */}
            <div ref={thoughtMark.ref} highlight={thoughtMark.highlight} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: 8, marginLeft: 28 }}>
              <BoundedMarkdown text={block.thinking} tone="muted" at={block.at} />
            </div>
          </Collapse>
          {head.lines}
        </div>
      )}
      {showText && (
        <div ref={proseRef} highlight={textMark.highlight} paintTransform={prose.rise} onMouseUp={(event) => noteQuoteMouseUp(renderer, event, { paneId, threadId, seq: block.seq, role: 'assistant', sourceText: block.text })} {...(block.complete ? messageMenuHandlers(renderer, { paneId, threadId, seq: block.seq, role: 'assistant', sourceText: block.text }) : {})} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingLeft: 2, paddingRight: 2 }}>
          <BoundedMarkdown text={text} tone={tone} stream={stream} at={block.at} linkedVideos />
          {prose.lines}
        </div>
      )}
    </>
  )
})

// ---- runtime tasks, subagents and delegations (compact) ----

export function RuntimeTaskRow({ task, thread, actions }: { task: RuntimeTask; thread?: Thread; /** Icon buttons kept at the right edge, after the status. */ actions?: React.ReactNode }) {
  const t = useTheme()
  const active = isTaskActive(task)
  const noun = task.kind === 'agent' ? 'agent' : task.kind === 'process' ? 'process' : 'monitor'
  const status = active
    ? task.status === 'waiting' ? 'Monitoring' : task.status === 'stopping' ? 'Stopping' : 'Active'
    : task.status === 'failed' ? 'Failed' : task.status === 'stopped' || task.status === 'interrupted' ? 'Stopped' : 'Completed'
  const tree = useTreeSlot()
  const line = (
    <RowLine
      icon={task.kind === 'process' ? T.terminal : T.robot}
      label={task.kind === 'agent' ? `${active ? 'Delegating' : 'Delegated'} ${task.title}` : `Started ${noun} · ${task.title}`}
      trailing={
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Label color={task.status === 'failed' ? t.red : muted(t, 0.55)} size={11}>
            {status}
          </Label>
          {actions}
        </div>
      }
      chevron={task.kind === 'agent' ? 'forward' : undefined}
      onClick={thread ? () => openThread(thread.id, (thread as StateThread).machineId) : undefined}
    />
  )
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', paddingTop: 4, paddingBottom: 4 }}>
      {/* A delegated agent's row pins its child thread as a tab (ADE-54), like the launch members. */}
      {task.kind === 'agent' && thread ? <PinRow id={thread.id} title={thread.title || task.title}>{line}</PinRow> : line}
      {tree.lines}
    </div>
  )
}

/**
 * How far the members' stem reaches up into the 48px header: to `TICK_GAP` under the 24px badge (which ends 36px down). The
 * first member draws it as part of its own stem (`TreeGroup` `inset`), so the line from the badge to the last member is one
 * kind of piece in one pixel column. A separate piece drawn by the header could round to the next column at 1x and kink.
 */
const LAUNCH_STEM_REACH = 48 - (36 + TICK_GAP)

/** "N subagents" / "N delegated agents": counts by phase, members on expand.
 *  A member with a known child thread takes its title and phase and opens it. */
const LaunchGroupRow = memo(function LaunchGroupRow({ kind, blocks, ctx }: { kind: 'subagents' | 'delegations'; blocks: Block[]; ctx: RowContext }) {
  const t = useTheme()
  const members = useMemo(
    () =>
      blocks.map((block) => {
        const task = block.kind === 'runtime_task' ? block.task : block.kind === 'tool' ? ctx.tasksByToolCall.get(block.call.id) : undefined
        const call = block.kind === 'tool' ? block : null
        const thread = launchThread(block, ctx)
        const title = thread?.title || task?.title || (call ? toolLine(call.call, call.complete).detail : '') || (kind === 'subagents' ? 'Subagent' : 'Delegated agent')
        let phase: SubagentPhase = nativeLaunchState(thread, task?.status, call).phase
        if (kind === 'delegations' && call) {
          const state = launchState(thread, call, undefined, parseDelegateResult(call.output)?.status)
          phase = state.phase === 'working' || state.phase === 'waiting' ? 'working' : state.phase === 'failed' ? 'failed' : state.phase === 'stopped' ? 'stopped' : 'done'
        }
        // The harness a delegation runs on, resolved as its member row does: the child thread, else the call's result, else its input.
        const harness = thread?.provider.kind ?? (call ? parseDelegateResult(call.output)?.provider ?? parseDelegateInput(call.call.input).provider : null)
        return { key: block.id, title, phase, threadId: thread?.id, block, thread, task, harness }
      }),
    [blocks, ctx, kind],
  )
  const counts = subagentCounts(members.map((m) => m.phase))
  const segments = subagentStatusSegments(counts)
  const defaultOpen = kind === 'subagents' ? subagentGroupDefaultOpen(counts) : launchGroupDefaultOpen(launchCounts(members.map((m) => m.phase)))
  const [chosen, setChosen] = useRowState<boolean | null>(`launch:${blocks[0]!.id}`, null)
  const expanded = chosen ?? defaultOpen
  const title = kind === 'subagents' ? subagentGroupTitle(members.length) : launchGroupTitle(members.length)
  const tree = useTreeSlot()
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', marginTop: 4, marginBottom: 4 }}>
      <div
        testId={`launch-group-${blocks[0]!.id}`}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={title}
        onClick={() => { if (!expanded) markTreeOpen(); setChosen(!expanded) }}
        onKeyDown={(e) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') {
            e.preventDefault?.()
            if (!expanded) markTreeOpen()
            setChosen(!expanded)
          }
        }}
        style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10, paddingTop: 6, paddingBottom: 6, paddingRight: 6, cursor: 'pointer' }}
      >
        {kind === 'delegations'
          ? <HarnessMarks kinds={members.map((m) => m.harness)} />
          : <div style={{ display: 'flex', width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: t.buttonSecondary, flexShrink: 0 }}>
            {kind === 'subagents' && members[0]?.thread ? <ProviderMark kind={members[0].thread.provider.kind} size={13} /> : <Icon source={T.robot} size={13} color={muted(t)} />}
          </div>}
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
          <Label color={fg(t, 0.88)} lineHeight={20} style={{ hover: { color: t.text } }}>
            {title}
          </Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {segments.map((segment, i) => (
              <Label key={segment.phase} color={segment.phase === 'failed' ? t.red : muted(t)} size={12} lineHeight={16}>
                {`${i > 0 ? '· ' : ''}${segment.text}`}
              </Label>
            ))}
          </div>
        </div>
        <Chevron open={expanded} color={fg(t, 0.55)} size={12} />
      </div>
      <PanelPresence show={expanded}><PanelEnter>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, marginLeft: 28, paddingBottom: 4 }}>
          {/* Hung from the 24px badge's centre; each member's status glyph sits 6px into its row. */}
          <TreeGroup x={12 - 28} tickEnd={6 - TICK_GAP} inset={LAUNCH_STEM_REACH} gap={1} open={expanded}>
            {members.map((member, i) => (
              <TreeItem key={member.key} joint="node" last={i === members.length - 1} index={i} count={members.length} anchor={16}>
                <TreeBox><LaunchMember grouped block={member.block} thread={member.thread} task={member.task} delegated={kind === 'delegations'} /></TreeBox>
              </TreeItem>
            ))}
          </TreeGroup>
        </div>
      </PanelEnter></PanelPresence>
      {tree.lines}
    </div>
  )
})

export { isDelegationLaunchBlock }

/** The agent that answered for the user, under its current name (titles change after the answer); the lead is "Coordinator". */
function answererNow(by: RequestAnswerer): RequestAnswerer {
  const thread = getState().threads.find((t) => t.id === by.thread_id) ?? getNav().children[by.thread_id]
  if (!thread) return by
  return { ...by, title: thread.coordinator_project_id ? 'Coordinator' : thread.title || by.title }
}
