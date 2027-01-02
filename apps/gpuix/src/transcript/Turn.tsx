import { PixelMark } from '../kit/PixelMark.tsx'
import type { PixelMarkKind } from '../kit/pixelMarks.ts'
import { Working, WorkingGlyph } from '../kit/Working.tsx'
import { useWorkspaceProgress } from '../groups/store.ts'
import { useSessionProgress } from './sessionProgress.ts'
import { sessionProgressLabel } from '../../../../packages/koko-client/src/sessionProgress.ts'
import { workspaceProgressLabel } from '../../../../packages/koko-client/src/groups.ts'
import { SUBAGENT_PROMPT_CLAMP_LINES } from '../../../../packages/koko-client/src/messageClamp.ts'
import { OutsideChange, OutsideEditsNotice } from './OutsideChange.tsx'
import { PageRow } from './PageRow.tsx'
import { PrCard, PrStateWave } from './PrCard.tsx'
import { expiredQuestion } from '../../../../packages/koko-client/src/requestCards.ts'
import type { PublicInstance } from '@gpuix/react'
import { McpAppCard } from './McpAppCard.tsx'
import { VisualCard } from './Visual.tsx'
import { agentItemTool, agentItemWriteResult, parseAgentItemResult, placeItemCards } from '../../../../packages/koko-client/src/agentItemTools.ts'
import { AgentItemCard } from '../coordinator/AgentItem.tsx'
// One turn (`Turn` in `views/Transcript.tsx`): the user's bubble, live work
// under "Working for", or the settled work (delegations visible, the rest
// folded under "Worked for"), then its visuals, MCP apps and page rows, then
// the answer with its error/stopped lines, the "Edited N files" card and the footer.
import { SubagentDivider } from '../subagents/Page.tsx'
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useFindMark, useFindTarget, useOpenForFind } from '../find/mark.ts'
import { anyVisible, memberVisible, useTranscriptDensity } from './density.ts'
import { calendarDateKey, calendarDateLabel, elapsedSince } from '../shared/lib/format.ts'
import { clockTime } from './clock.ts'
import { isImageGenerationTool } from '../../../../packages/koko-client/src/toolActivity.ts'
import { responseImages } from '../../../../packages/koko-client/src/responseImages.ts'
import { chunkRuns, isAgentLaunchBlock, isDelegationLaunchBlock, isOrchestrationBlock } from '../shared/lib/workChunks.ts'
import { buildWorkHierarchy, shouldRevealLiveText, type Block, type TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import type { ContentPart, Problem, RuntimeTask, ThreadId, ThreadsSessionProgress } from '../../../../packages/koko-client/src/types.ts'
import { removePending, updatePending, usePendingSend } from '../composer/pending.ts'
import { machineName } from '../composer/outbox.ts'
import { heldWaitingLabel, updateWaitingLabel, waitingLabel } from '../../../../packages/koko-client/src/pendingSends.ts'
import { useNewChat } from '../composer/newChats.ts'
import { PREPARING_WORKTREE } from '../../../../packages/koko-client/src/newChat.ts'
import { restoreToComposer, retryPending } from '../composer/store.ts'
import { threadClient, useApp } from '../state.ts'
import { TranscriptTail } from './Window.tsx'
import { isWindowVisible } from '../native/visibility.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Icon } from '../icons.tsx'
import { useLoopVisibility } from '../native/loop-visibility.ts'
import { useLoaderSecond } from '../MatrixLoader.tsx'
import { clockDuration, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { liveMark, useHeld } from './liveMark.ts'
import { SwapOnChange } from '../motion/kit.tsx'
import { MessageAction } from './MessageAction.tsx'
import { CopyAction, messageText, SaveToNoteAction, UserBubble } from './bubble.tsx'
import { ShareImageAction } from './ShareImageDialog.tsx'
import { PinAction } from './PinAction.tsx'
import { toastProblem } from '../problems/toast.ts'
import { runWorkspaceSkip } from './workspaceSkip.ts'
import { T } from './glyphs.ts'
import { ThreadImage } from './ThreadImage.tsx'
import { ImageGallery } from './ImageGallery.tsx'
import { galleryEligible, groupImageRuns } from './imageGallery.ts'
import { alpha, Chevron, META, muted, Para, ROW_LINE, RowIcon, TEXT } from './kit.tsx'
import { Collapse, Rise } from '../motion/kit.tsx'
import { Shimmer } from './motion.tsx'
import { agentName } from '../requests/model.ts'
import { TurnProblem, TurnTextProblem } from './TurnProblem.tsx'
import { silenceNotice } from '../../../../packages/koko-client/src/silence.ts'
import { isEventNotice } from './EventNotices.tsx'
import { GROUP_TREE, HEADER_STEM, useFindInWork, WorkRows, type RowContext } from './rows.tsx'
import { markTreeOpen, TreeGroup, TreeLines } from '../tree/Tree.tsx'
import { hydrateToolOutput, regenerateReply, reportError, interrupt, useChildThreads, useRowState, useTurnDiff, type ToolBlock } from './store.ts'
import { EditedFilesCard } from './EditedFiles.tsx'
import { ForkFromTurnDialog } from './ForkFromTurnDialog.tsx'
import { signedOutRecipe, type LoginRecipe } from '../../../../packages/koko-client/src/loginRecipes.ts'
import { commandOf, printedText } from '../../../../packages/koko-client/src/signIn.ts'
import { A } from '../motion/actionGlyphs.ts'
import { PalMemoryReceipts } from '../pals/Receipts.tsx'
import { PalThinkingRow, PalTurnActionCards } from '../pals/PalTurnCards.tsx'
import { usePalForThread, usePalsUi } from '../pals/store.ts'
import { PalConsultationRow, extractPalMentions } from './PalConsultationRow.tsx'

const isTaskActive = (task: RuntimeTask) => task.status === 'pending' || task.status === 'running' || task.status === 'waiting' || task.status === 'stopping'

export const turnTimestamp = (group: TurnGroup) => group.startedAt || group.user?.at || group.work[0]?.at || group.end?.at || ''

/** Runtime tasks this turn launched, keyed by the tool call that started them. */
function tasksOf(work: readonly Block[]): Map<string, RuntimeTask> {
  const map = new Map<string, RuntimeTask>()
  for (const block of work) if (block.kind === 'runtime_task' && block.task.tool_call_id) map.set(block.task.tool_call_id, block.task)
  return map
}

// Reuse sign-in detection across immutable command results. Only the last
// signed-out command for a CLI gets the chip, including across nested calls.
const recipes = new WeakMap<Block, LoginRecipe | null>()
function cachedSignIns(work: readonly Block[]) {
  const latest = new Map<string, string>()
  const result = new Map<string, LoginRecipe>()
  for (const block of work) {
    if (block.kind !== 'tool' || !block.complete) continue
    let recipe = recipes.get(block)
    if (recipe === undefined) {
      const command = commandOf(block.call.input)
      recipe = command ? signedOutRecipe(command, printedText(block.output, block.stream)) : null
      recipes.set(block, recipe)
    }
    if (!recipe) continue
    const previous = latest.get(recipe.cli)
    if (previous) result.delete(previous)
    latest.set(recipe.cli, block.call.id)
    result.set(block.call.id, recipe)
  }
  return result
}

export function DateSeparator({ at }: { at: string }) {
  const t = useTheme()
  const line = alpha(t.border, 0.55)
  return (
    <div testId={`date-${calendarDateKey(at)}`} style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: 16, paddingBottom: 16 }}>
      <div style={{ height: 1, minWidth: 16, flexGrow: 1, backgroundColor: line }} />
      <Label color={muted(t, 0.55)} size={11} weight={500} lineHeight={16}>
        {calendarDateLabel(at)}
      </Label>
      <div style={{ height: 1, minWidth: 16, flexGrow: 1, backgroundColor: line }} />
    </div>
  )
}

/** The mark shows what the agent is doing (`liveMark`) and animates independently; elapsed labels update once a second. */
export function WorkingHeader({ since, lastAt, quiet, threadId, doing, startup }: { since: string; lastAt: number; quiet: boolean; threadId: ThreadId; /** What the call in flight does; null while the agent thinks. */ doing: PixelMarkKind | null; startup?: ThreadsSessionProgress }) {
  const t = useTheme()
  const loop = useLoopVisibility()
  useLoaderSecond(loop.visible)
  const kind = useApp(s => s.open.thread?.provider.kind)
  const c = useControls()
  const mark = useHeld(doing)
  const [stopping, setStopping] = useState(false)
  const elapsedMs = elapsedSince(since, Date.now())
  // Nothing has arrived from the agent for a long time and nothing is running: say so, with a way out.
  const silence = quiet ? silenceNotice(Date.now() - lastAt, agentName(startup?.provider ?? kind)) : null
  return (
    <div ref={loop.ref} testId="working-header" style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: -2 }}>
      <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <SwapOnChange kind="icon" active={startup ? `start:${startup.provider}` : (mark ?? 'thinking')} style={{ width: 16, height: 16 }}>
          {startup ? <ProviderMark kind={startup.provider} size={14} /> : mark ? <PixelMark kind={mark} /> : <WorkingGlyph size={16} color={c.accent} />}
        </SwapOnChange>
      </div>
      {startup ? (
        <div testId="session-startup" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Shimmer text={sessionProgressLabel(startup)} color={muted(t)} lineHeight={TEXT.lineHeight} />
          {elapsedMs >= 1000 && (
            <Label color={muted(t, 0.7)} lineHeight={TEXT.lineHeight}>
              {`· ${clockDuration(elapsedMs)}`}
            </Label>
          )}
        </div>
      ) : (
        <Label color={muted(t)} lineHeight={TEXT.lineHeight}>
          {`Working for ${clockDuration(elapsedMs)}`}
        </Label>
      )}
      {silence && <div testId="silence-notice"><Label color={muted(t)} lineHeight={TEXT.lineHeight}>{`· ${silence}`}</Label></div>}
      {silence && <Button size="sm" variant="ghost" testId="silence-stop" disabled={stopping} onClick={() => { setStopping(true); void interrupt(threadId).catch(() => setStopping(false)) }}>{stopping ? 'Stopping…' : 'Stop'}</Button>}
    </div>
  )
}

/** When this turn last showed anything: its newest block, else the message that started it. */
function lastActivityAt(group: TurnGroup): number {
  let last = Date.parse(group.user?.at ?? '') || 0
  for (const block of group.work) last = Math.max(last, Date.parse(block.at) || 0)
  return last || Date.now()
}

function itemCards(group: TurnGroup) {
  return placeItemCards(group.work.flatMap(block => {
    if (block.kind !== 'tool' || !block.complete || block.isError || !agentItemTool(block.call.name)?.write) return []
    const result = agentItemWriteResult(parseAgentItemResult(block.output))
    return result ? [{ id: block.call.id, result }] : []
  }), group.answer?.text)
}

export const Turn = memo(function Turn({ group, threadId, isLast, threadRunning, userRef }: { group: TurnGroup; threadId: ThreadId; isLast: boolean; threadRunning: boolean; userRef?: (node: PublicInstance | null) => void }) {
  const t = useTheme()
  const pal = usePalForThread(threadId)
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const palCalm = !!pal && !showTechnical
  const subagentThread = useApp(s => s.open.thread?.subagent ? s.open.thread : null)
  const subagent = !!subagentThread
  const firstUserId = useApp(s => (subagent ? s.open.blocks.find(b => b.kind === 'user')?.id : undefined))
  // An optimistic send the daemon rejected (`composer/pending.ts`): its bubble stays, with Retry and Edit, and no turn runs.
  const send = usePendingSend(threadId, group.user?.id)
  const failed = send?.state === 'failed' && !send.dismissed
  // A new chat in worktree mode: its first turn starts once the daemon has made the worktree (`composer/newChats.ts`).
  const chat = useNewChat(threadId)
  const preparing = !!chat && chat.worktree && chat.state === 'creating' && chat.messageId === group.user?.id
  // A group's worktrees are made one repository at a time: "Preparing worktrees… 2 of 3" (`threads.workspace_progress`).
  const progress = useWorkspaceProgress(preparing ? threadId : null)
  // A send queued for a machine that is away: "Waiting for satyamas" until it takes it (`composer/outbox.ts`).
  // A send held by its agent's update: "Waiting for Codex update" until the wait ends.
  const waiting =
    send?.state === 'waiting'
      ? send.held
        ? heldWaitingLabel(chat?.machineName ?? machineName(send.machineId))
        : waitingLabel(chat?.machineName ?? machineName(send.machineId))
      : send?.state === 'waiting_update' && send.updateAgent
        ? updateWaitingLabel(send.updateAgent)
        : null
  // A long live turn can start before the loaded page, so its user message (and
  // with it `running`) is missing; the thread's status still says it is live.
  // Older daemons could save late output without a second turn end.
  // Keep that report readable without claiming the idle agent is working.
  const lateReport = group.continuation && !group.end && !threadRunning
  const isPalOnlyTurn = (!!group.user?.pal_mentions?.length
      || !!(group.consultations?.length)
      || (group.user?.message?.parts ? extractPalMentions(group.user.message.parts).length > 0 : false))
    && !group.continuation
    && group.work.length === 0
    && group.approvals.length === 0
    && !(group.visuals?.length)
    && !(group.pages?.length)
    && !(group.apps?.length)
  const running = !isPalOnlyTurn && !failed && isLast && !lateReport && (group.running || (threadRunning && !group.end))
  const tasksByToolCall = useMemo(() => tasksOf(group.work), [group.work])
  const hierarchy = useMemo(() => buildWorkHierarchy(group.work), [group.work])
  // A context refresh lands in the turn it followed but is its own row below the turn (`Transcript.tsx`), not part of its work;
  // once the turn settles, so are its event notices (account switches and waits with their Undo and Cancel, harness
  // switches, background compactions): wavy rows between turns (`EventNotices.tsx`).
  const roots = useMemo(() => hierarchy.roots.filter((block) => block.kind !== 'rotation' && (running || !isEventNotice(block))), [hierarchy, running])
  // Launch rows open the child thread they started; look the children up only when there are launches.
  const launches = useMemo(
    () => group.work.some((b) => (b.kind === 'tool' && (isAgentLaunchBlock(b, tasksByToolCall.get(b.call.id)) || isDelegationLaunchBlock(b))) || (b.kind === 'runtime_task' && b.task.kind === 'agent')),
    [group.work, tasksByToolCall],
  )
  const children = useChildThreads(threadId, launches)
  // A delegation result too large to send with the transcript arrives omitted, and without it the row does not know
  // which child it started, so it says Working after the agent finishes and cannot open the child. Fetch the saved
  // result once when the turn appears (the group header counts from it too, expanded or not), quietly: a failed
  // fetch shows no toast and is not retried on remount.
  useEffect(() => {
    for (const block of group.work) if (block.kind === 'tool' && block.outputOmitted && isDelegationLaunchBlock(block)) void hydrateToolOutput(threadId, block, { quiet: true })
  }, [group.work, threadId])
  const cards = useMemo(() => itemCards(group), [group.work, group.answer?.text])
  const signIn = useMemo(() => cachedSignIns(group.work), [group.work])
  const plain = useMemo<RowContext>(() => ({
    threadId, running, tasksByToolCall: new Map(), childrenByParent: new Map(), children: [],
    inlineItemIds: running ? undefined : new Set<string>(),
  }), [threadId, running])
  const ctx = useMemo<RowContext>(() => {
    if (!tasksByToolCall.size && !hierarchy.childrenByParent.size && !children.length &&
      !signIn.size && !cards.inlineCallIds.size) return plain
    return { threadId, running, tasksByToolCall, childrenByParent: hierarchy.childrenByParent, children,
      inlineItemIds: running ? undefined : cards.inlineCallIds, signIn }
  }, [plain, threadId, tasksByToolCall, hierarchy, children, cards, running, signIn])
  const settled = useMemo(() => {
    const agentBlocks: Block[] = []
    const disclosureBlocks: Block[] = []
    for (const block of roots) {
      if (
        block.kind === 'user' ||
        (lateReport && block.kind === 'assistant') ||
        (block.kind === 'tool' && isAgentLaunchBlock(block, tasksByToolCall.get(block.call.id))) ||
        (block.kind === 'runtime_task' && block.task.kind === 'agent') ||
        isOrchestrationBlock(block) ||
        (block.kind === 'notice' && !group.answer) ||
        // A question a restart cut off still wants an answer (its "Reply in chat"), and an answer an agent gave for the user
        // ("Answered by Coordinator") is the user's to see: both stay outside the fold.
        (block.kind === 'approval' && (expiredQuestion(block.approval, block.decision) || !!block.answeredBy))
      )
        agentBlocks.push(block)
      else if (block.kind !== 'visual') disclosureBlocks.push(block)
    }
    return { agentBlocks, disclosureBlocks }
  }, [roots, tasksByToolCall, group.answer, lateReport])
  const [expanded, setExpanded] = useRowState(`work:${group.key}`, false)
  // Find in thread: a match in the folded work opens "Worked for"; one in the prompt marks the bubble.
  const foldFindInside = useFindInWork(running ? null : settled.disclosureBlocks, ctx)
  useOpenForFind(foldFindInside, expanded, setExpanded)
  // Density (`density.ts`): a fold whose contents all fold away hides its header too; Find reveals it.
  const density = useTranscriptDensity()
  const foldVisible = settled.disclosureBlocks.length > 0 && (density === 'all' || !!foldFindInside || anyVisible(settled.disclosureBlocks, density, group.liveThinkingId, ctx.childrenByParent))
  const workedFor = group.end ? clockDuration(group.end.durationMs) : ''
  const workedLabel = workedFor ? `Worked for ${workedFor}` : 'Worked'
  const promptTarget = useFindTarget(group.user?.seq, 'message')
  const promptMark = useFindMark(promptTarget, promptTarget?.occurrence ?? null)
  const markPrompt = promptMark.ref
  const promptRef = useCallback((node: PublicInstance | null) => { userRef?.(node); markPrompt?.(node) }, [userRef, markPrompt])
  // The fold: when this turn settles while it is on screen at the tail, the "Worked for" disclosure first shows its work, then closes
  // with the same 220 ms height tween as a click (the rows fold away instead of vanishing). A turn first rendered settled, one the reader
  // has scrolled away from, a hidden window and Reduce Motion skip it; the anchor logic in `Transcript.tsx` is untouched.
  const tail = useContext(TranscriptTail)
  const wasRunning = useRef(running)
  const [folding, setFolding] = useState(false)
  if (running) wasRunning.current = true
  else if (wasRunning.current) {
    wasRunning.current = false
    if (PATCHED_NATIVE && !REDUCED_MOTION && tail.current && isWindowVisible()) setFolding(true)
  }
  useEffect(() => {
    if (!folding) return
    // One beat for the expanded rows to paint, so the close has a height to measure.
    const timer = setTimeout(() => { setFolding(false); setExpanded(false) }, 64)
    return () => clearTimeout(timer)
  }, [folding])
  const hasLiveWork = group.work.some(
    (b) =>
      (b.kind === 'tool' && !b.complete) ||
      (b.kind === 'runtime_task' && isTaskActive(b.task)) ||
      (b.kind === 'assistant' && !b.complete && (b.id === group.liveThinkingId || shouldRevealLiveText(b.text, b.complete))) ||
      (b.kind === 'approval' && !b.decision),
  )
  // Between calls the newest run says "thinking" in its tail, instead of a separate row blinking in under it.
  const sourceSeq = send ? undefined : group.user?.seq
  const source = useMemo(() => sourceSeq == null ? undefined : { threadId, seq: sourceSeq }, [threadId, sourceSeq])
  const editable = !subagent && !send && !preparing
  const disabled = threadRunning || running
  const edit = useMemo(() => editable ? { threadId, turnId: group.turnId, disabled } : undefined, [editable, threadId, group.turnId, disabled])
  // Calm mode hides the work, never what the person did: cards they answered and messages they sent into the turn.
  const palOwn = useMemo(
    () => (palCalm ? settled.agentBlocks.filter((b) => b.kind === 'approval' || b.kind === 'user') : []),
    [palCalm, settled.agentBlocks],
  )
  const palSent = useMemo(() => (palCalm && running ? roots.filter((b) => b.kind === 'user') : []), [palCalm, running, roots])
  const doing = useMemo(() => running ? liveMark(group.work) : null, [running, group.work])
  const endsInRun = useMemo(() => {
    if (!running || hasLiveWork) return false
    const last = chunkRuns(roots, tasksByToolCall).at(-1)
    return last?.kind === 'run' && last.blocks.some(block => memberVisible(block, density, group.liveThinkingId, ctx.childrenByParent))
  }, [running, hasLiveWork, roots, tasksByToolCall, density, group.liveThinkingId, ctx.childrenByParent])
  const sessionStartup = useSessionProgress(running ? threadId : null)
  const startup =
    sessionStartup &&
    !waiting &&
    !preparing &&
    !hasLiveWork &&
    roots.length === 0 &&
    (!group.turnId || sessionStartup.turn_id === group.turnId)
      ? sessionStartup
      : undefined
  // A failed skip says so with a retry, instead of seeding just carrying on.
  const skipSeeding = () => runWorkspaceSkip(
    async () => {
      const client = threadClient(threadId)
      if (!client) throw new Error('Reconnect and try again.')
      await client.call('threads.workspace_skip', { thread_id: threadId })
    },
    (error, retry) => toastProblem(error, { action: 'skip seeding dependencies', retry }),
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {subagentThread && group.user?.id === firstUserId && <SubagentDivider thread={subagentThread} />}
      {group.user && (
        <div ref={promptRef} highlight={promptMark.highlight} testId={`turn-user:${group.user.id}`} style={{ paddingBottom: running ? 20 : 16 }}>
          <UserBubble steered={group.user.steered} parts={group.user.message.parts} at={group.user.at} id={group.user.id} seq={group.user.seq} source={source} clampLines={subagent ? SUBAGENT_PROMPT_CLAMP_LINES : undefined} clampLabel={subagent ? 'Show full prompt' : undefined} clampTestId={subagent ? 'subagent-prompt-toggle' : undefined} edit={edit} pinThreadId={subagent ? undefined : threadId} threadId={threadId} interactionMode={group.user.interactionMode} />
          {failed && <SendFailed threadId={threadId} id={send.id} error={send.error} parts={group.user.message.parts} newChat={chat?.state === 'failed' && chat.messageId === send.id} />}
          {waiting && !running && <div testId={`send-waiting:${send!.id}`} style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 6 }}><Label color={muted(t)} size={12} lineHeight={16}>{waiting}</Label></div>}
        </div>
      )}

      {running && palCalm && pal && (
        <div testId="pal-live-work" style={{ display: 'flex', flexDirection: 'column', paddingBottom: 8 }}>
          {palSent.length > 0 && <WorkRows compact blocks={palSent} ctx={ctx} />}
          <PalThinkingRow pal={pal} group={group} />
          <PalTurnActionCards pal={pal} group={group} threadId={threadId} />
        </div>
      )}

      {running && !palCalm && (
        <div testId="live-work" style={{ display: 'flex', flexDirection: 'column', paddingBottom: 8 }}>
          <WorkingHeader since={group.startedAt || group.user?.at || group.work[0]?.at || ''} lastAt={lastActivityAt(group)} quiet={!hasLiveWork} threadId={threadId} doing={doing} startup={startup} />
          {roots.length > 0 && (
            <div style={{ marginTop: 4 }}>
              <WorkRows compact blocks={roots} ctx={ctx} tone="bright" liveTextId={group.liveTextId} liveThinkingId={group.liveThinkingId} waiting={endsInRun} />
            </div>
          )}
          {/* `thinkingRow`: `t-row-enter` each time it mounts. */}
          {!hasLiveWork && !endsInRun && !startup && (
            <Rise kind="row" style={{ marginTop: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Working mark={preparing && !waiting ? 'setup' : undefined} size={14} label={waiting ?? (preparing ? (progress ? workspaceProgressLabel(progress) : PREPARING_WORKTREE) : 'Thinking')} color={muted(t)} lineHeight={TEXT.lineHeight} />
                {preparing && progress?.step === 'seeding' && (
                  <div testId="workspace-seed-skip" role="button" aria-label="Skip seeding dependencies" tabIndex={0}
                    onClick={skipSeeding}
                    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') skipSeeding() }}
                    style={{ display: 'flex', alignItems: 'center', height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 7, cursor: 'pointer', hover: { backgroundColor: t.hover } }}>
                    <Label color={muted(t)} size={12} lineHeight={16} weight={500}>Skip</Label>
                  </div>
                )}
              </div>
            </Rise>
          )}
        </div>
      )}

      {!running && palCalm && pal && (
        <>
          {palOwn.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 8 }}>
              <WorkRows compact blocks={palOwn} ctx={ctx} />
            </div>
          )}
          <PalTurnActionCards pal={pal} group={group} threadId={threadId} />
        </>
      )}

      {!running && !palCalm && (settled.agentBlocks.length > 0 || foldVisible) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 12 }}>
          {settled.agentBlocks.length > 0 && <WorkRows compact blocks={settled.agentBlocks} ctx={ctx} />}
          {foldVisible && (
            <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4 }}>
              <div
                testId={`worked-${group.key}`}
                role="button"
                tabIndex={0}
                aria-expanded={expanded || folding}
                aria-label={workedLabel}
                onClick={() => { if (!expanded) markTreeOpen(); setExpanded(!expanded) }}
                onKeyDown={(e) => {
                  const k = e.key?.toLowerCase()
                  if (k === 'enter' || k === 'space' || e.key === ' ') {
                    e.preventDefault?.()
                    if (!expanded) markTreeOpen()
                    setExpanded(!expanded)
                  }
                }}
                style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
              >
                {(expanded || folding) && <TreeLines shape={HEADER_STEM} />}
                <RowIcon source={T.hammer} color={muted(t)} />
                <Label color={muted(t)} lineHeight={ROW_LINE} truncate style={{ flexGrow: 1, hover: { color: t.text } }}>
                  {workedLabel}
                </Label>
                <Chevron open={expanded || folding} color={muted(t, 0.65)} />
              </div>
              <Collapse instant={settled.disclosureBlocks.length >= 48} open={expanded || folding} testId={`worked-panel-${group.key}`}>
                <div style={{ paddingTop: 2, marginLeft: 22 }}>
                  <TreeGroup {...GROUP_TREE} inset={2} gap={2} open={expanded || folding}>
                    <WorkRows compact blocks={settled.disclosureBlocks} ctx={ctx} />
                  </TreeGroup>
                </div>
              </Collapse>
            </div>
          )}
          <div style={{ height: 1, marginTop: 4, backgroundColor: t.border }} />
        </div>
      )}

      {/* Visuals, MCP apps and pages a command asked to open: one slot after the work, live or settled. A card that waits
          on the reader is the newest thing in the turn, right above the composer, and the list's tail follow brings it
          into view like any new output. The slot is the same child of this row before and after the turn settles (the
          live work folds above it and the answer rows follow it), so a card never remounts and its page keeps its
          state: a half-picked option, its scroll and the answer draft. */}
      {group.visuals?.map(block => <VisualCard key={block.id} visual={block.visual} answer={block.answer} threadId={threadId} />)}
      {group.pages?.map(block => <PageRow key={block.id} threadId={threadId} request={block.request} resolution={block.resolution} />)}
      {group.apps?.map(block => <McpAppCard key={block.id} block={block} threadId={threadId} />)}
      {group.consultations?.map(block => <PalConsultationRow key={block.id} block={block} threadId={threadId} />)}

    </div>
  )
})

/** Whether `AnswerImages` has any direct images or root image-generation tool blocks to show for `group`. */
export const hasAnswerImages = (group: TurnGroup) =>
  group.images.length > 0 || group.work.some((b): b is ToolBlock => b.kind === 'tool' && b.origin.kind === 'root' && isImageGenerationTool(b.call))

export const AnswerImages = memo(function AnswerImages({ group, threadId }: { group: TurnGroup; threadId: ThreadId }) {
  const t = useTheme()
  const imageTools = useMemo(() => group.work.filter((b): b is ToolBlock => b.kind === 'tool' && b.origin.kind === 'root' && isImageGenerationTool(b.call)), [group.work])
  const images = useMemo(() => {
    const all = [...group.images.map((image) => ({ source: image.source, label: 'Agent image', at: image.at })), ...imageTools.flatMap((b) => responseImages(b.output).map((image) => ({ ...image, at: b.at })))]
    return [...new Map(all.map((image) => [image.source, image])).values()]
  }, [group.images, imageTools])
  // Generated images are answer content even while the fold is closed
  // (`GeneratedImageOutputLease`): fetch their omitted results once settled.
  useEffect(() => {
    for (const block of imageTools) if (block.outputOmitted) void hydrateToolOutput(threadId, block)
  }, [imageTools, threadId])
  // Two or more answer images form one gallery strip (#173); a lone image keeps its full presentation.
  const runs = groupImageRuns(images, image => galleryEligible(image.source))
  return <div style={{ display: 'flex', flexDirection: 'column' }}>
          {runs.map((run, i) => run.kind === 'gallery'
            ? <ImageGallery key={`gallery:${i}`} threadId={threadId} images={run.items.map(image => ({ source: image.source, alt: image.label, at: image.at }))} />
            : <ThreadImage key={run.item.source} threadId={threadId} source={run.item.source} alt={run.item.label} at={run.item.at} />)}
  </div>
})

/** Regenerate the last reply (#252): re-sends the last message as-is. The
 *  daemon sends exactly one new turn even on a double-click. */
function RegenerateAction({ threadId }: { threadId: ThreadId }) {
  const [busy, setBusy] = useState(false)
  return (
    <MessageAction
      testId="answer-regenerate"
      label="Regenerate"
      icon={T.rotateCcw}
      motion="regenerate"
      glyph={13.5}
      size="sm"
      disabled={busy}
      onClick={() => {
        if (busy) return
        setBusy(true)
        void regenerateReply(threadId)
          .catch((e) => reportError('Unable to regenerate', e))
          .finally(() => setBusy(false))
      }}
    />
  )
}

/** Fork from this reply (#277): opens the environment choice; the daemon
 *  copies the conversation through this turn into a new thread. */
function ForkAction({ threadId, turnId }: { threadId: ThreadId; turnId: string }) {
  const [choosing, setChoosing] = useState(false)
  return (
    <>
      <MessageAction testId="answer-fork" label="Fork from here" icon={A.forkHere} motion="forkHere" glyph={13.5} size="sm" onClick={() => setChoosing(true)} />
      {choosing && <ForkFromTurnDialog threadId={threadId} turnId={turnId} onClose={() => setChoosing(false)} />}
    </>
  )
}

/** Whether a settled turn has footer items or errors above its EditedFiles card. */
export const hasTurnFooterPre = (group: TurnGroup) =>
  !!group.end?.error ||
  group.end?.stopReason === 'interrupted' ||
  group.work.some((b) => b.kind === 'tool' && b.complete && !b.isError && !!agentItemTool(b.call.name)?.write)

/** Items and failure notices placed immediately above a turn's EditedFiles card. */
export const TurnFooterPre = memo(function TurnFooterPre({ group, threadId, lastOfTurn = true }: { group: TurnGroup; threadId: ThreadId; lastOfTurn?: boolean }) {
  const t = useTheme()
  const projectId = useApp(s => s.open.thread?.project_id)
  const cards = useMemo(() => itemCards(group), [group.work, group.answer?.text])
  useEffect(() => {
    if (!group.end) return
    for (const block of group.work) if (block.kind === 'tool' && block.outputOmitted && agentItemTool(block.call.name)?.write) void hydrateToolOutput(threadId, block)
  }, [threadId, group.work, group.end])
  void lastOfTurn
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {group.end && cards.below.map(card => <AgentItemCard key={card.id} result={card.result} inset={false} threadId={threadId} />)}
      {group.end?.error && (
        <FailedTurn threadId={threadId} error={group.end.error} problem={group.end.problem} parts={group.user?.message.parts} projectId={projectId} />
      )}
      {group.end?.stopReason === 'interrupted' && <Para color={muted(t)}>Stopped.</Para>}
    </div>
  )
})

export const TurnFooter = memo(function TurnFooter({
  group,
  threadId,
  isLast,
  lastOfTurn = true,
  hideEditedFiles = false,
  filesExpanded,
  filesShowAll,
  onToggleFilesExpanded,
  onToggleFilesShowAll,
}: {
  group: TurnGroup
  threadId: ThreadId
  isLast: boolean
  lastOfTurn?: boolean
  hideEditedFiles?: boolean
  filesExpanded?: boolean
  filesShowAll?: boolean
  onToggleFilesExpanded?: () => void
  onToggleFilesShowAll?: () => void
}) {
  const t = useTheme()
  const pal = usePalForThread(threadId)
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const palCalm = !!pal && !showTechnical
  const projectId = useApp(s => s.open.thread?.project_id)
  const subagentThread = useApp(s => s.open.thread?.subagent ? s.open.thread : null)
  const answerText = group.answer?.text ?? ''
  const cards = useMemo(() => itemCards(group), [group.work, group.answer?.text])
  useEffect(() => {
    if (!group.end) return
    for (const block of group.work) if (block.kind === 'tool' && block.outputOmitted && agentItemTool(block.call.name)?.write) void hydrateToolOutput(threadId, block)
  }, [threadId, group.work, group.end])
  // The edited-files card and fork act on the whole turn, so they show once,
  // under its last segment, never repeated under a late report's segment.
  const diff = useTurnDiff(threadId, group.turnId, !palCalm && !!group.end && lastOfTurn)
  // Regenerate (#252): the last settled turn can be re-asked as-is. A failed
  // turn keeps its own retry (`FailedTurn`); a rewound turn is history.
  const canRegenerate = isLast && lastOfTurn && (!!group.user || group.continuation) && !!group.end && !group.end.error && !group.running && !group.rewound && !subagentThread
  // Fork from here (#277): any settled assistant turn still in the conversation.
  const canFork = !palCalm && lastOfTurn && !!group.answer && !!group.end && !group.end.error && !group.running && !group.rewound && !group.discarded && !subagentThread
  return <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 10 }}>
          {/* A Pal's reply: what it remembered and read (`pals/Receipts.tsx`); nothing for other threads. */}
          <PalMemoryReceipts group={group} threadId={threadId} />
          {!hideEditedFiles && group.end && cards.below.map(card => <AgentItemCard key={card.id} result={card.result} inset={false} threadId={threadId} />)}
          {!hideEditedFiles && group.end?.error && (
            <FailedTurn threadId={threadId} error={group.end.error} problem={group.end.problem} parts={group.user?.message.parts} projectId={projectId} />
          )}
          {!hideEditedFiles && group.end?.stopReason === 'interrupted' && <Para color={muted(t)}>Stopped.</Para>}
          {!palCalm && !hideEditedFiles && diff && diff.files.length > 0 && (
            <EditedFilesCard
              diff={diff}
              threadId={threadId}
              turnId={group.turnId}
              canUndo={isLast && !group.discarded && !group.rewound}
              discarded={group.discarded}
              expanded={filesExpanded}
              showAll={filesShowAll}
              onToggleExpanded={onToggleFilesExpanded}
              onToggleShowAll={onToggleFilesShowAll}
            />
          )}
          {!palCalm && group.outside?.map((block) => <OutsideChange key={block.id} repos={block.repos} />)}
          {!palCalm && group.outsideEdits?.map((block) => <OutsideEditsNotice key={block.id} edits={block.edits} />)}
          {group.pulls?.map((block) => <PrCard key={block.id} link={block.link} />)}
          {/* The rewind itself is a wavy line before this turn (`RewindRow`); each turn it took out says so here. */}
          {group.discarded ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
              <Icon source={T.undo} size={12} color={muted(t)} />
              <Para color={muted(t)}>Changes discarded by a revert</Para>
            </div>
          ) : group.rewound && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
              <Icon source={T.undo} size={12} color={muted(t)} />
              <Para color={muted(t)}>Rewound · file changes kept</Para>
            </div>
          )}
          {(answerText.trim() || canRegenerate) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, marginTop: 6, marginLeft: -5, flexWrap: 'wrap' }}>
              {canFork && <ForkAction threadId={threadId} turnId={group.turnId} />}
              {canRegenerate && <RegenerateAction threadId={threadId} />}
              {answerText.trim() && <CopyAction text={answerText} testId="answer-copy" />}
              {answerText.trim() && <ShareImageAction markdown={answerText} threadId={threadId} testId="answer-share-image" />}
              {answerText.trim() && <SaveToNoteAction text={answerText} testId="answer-save-note" threadId={threadId} seq={group.answer?.seq} />}
              {answerText.trim() && group.answer && <PinAction threadId={threadId} messageId={group.answer.messageId} testId="answer-pin" />}
              {group.end?.at && (
                <Label color={t.textSecondary} size={META.size} lineHeight={META.lineHeight} style={{ marginLeft: 6, paddingLeft: 10, borderLeftWidth: 1, borderColor: t.borderLight, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {clockTime(group.end.at)}
                </Label>
              )}
            </div>
          )}
          {group.pulls?.map((block) => <PrStateWave key={`${block.id}:state`} link={block.link} />)}
          {isLast && subagentThread && <SubagentDivider thread={subagentThread} end />}
        </div>
})

/** A failed turn as a Problem row: the cause the daemon named (signed out, usage limit, offline, ...), else the agent's text sorted by its words. */
function FailedTurn({ threadId, error, problem, parts, projectId }: { threadId: ThreadId; error: string; problem?: Problem; parts?: ContentPart[]; projectId?: string }) {
  const t = useTheme()
  const provider = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread.provider : undefined))
  if (problem && provider) return <TurnProblem threadId={threadId} error={error} problem={problem} parts={parts} projectId={projectId} />
  return <TurnTextProblem error={error} projectId={projectId} />
}

/** Under a rejected send: a label naming the failure, its detail, Retry (same message id, so a send the daemon
 * did take is not doubled), Edit (back into the composer) and Dismiss (the prompt stays, this row goes). */
function SendFailed({ threadId, id, error, parts, newChat = false }: { threadId: ThreadId; id: string; error?: string; parts: ContentPart[]; newChat?: boolean }) {
  const t = useTheme()
  return (
    <Rise kind="row" style={{ alignItems: 'flex-end', width: '100%' }}>
      {/* Label plus detail: the label names the failure, the detail says what to do next and wraps
          instead of truncating, since its last clause is usually the actionable part. */}
      <div testId="send-failed" role="alert" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, marginTop: 8, padding: 12, maxWidth: '80%', borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface }}>
        <Label color={t.v('--destructive')} size={META.size} lineHeight={META.lineHeight} weight={600} style={{ textAlign: 'right' }}>
          {newChat ? 'This chat could not start' : 'Not sent'}
        </Label>
        <Label color={t.textSecondary} size={META.size} lineHeight={META.lineHeight} style={{ textAlign: 'right' }}>
          {/* `composer/failure.ts` wrote the reason: what happened, what to do, and that the text is saved. */}
          {error ?? "Koko didn’t answer. Try again. Your message is saved."}
        </Label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button size="sm" testId="send-retry" onClick={() => retryPending(threadId, id)}>Retry</Button>
          <Button variant="ghost" size="sm" testId="send-edit" onClick={() => {
            if (restoreToComposer(`thread:${threadId}`, parts, messageText(parts))) removePending(threadId, id)
          }}>Edit</Button>
          {/* Dismiss hides only this row: the prompt bubble above stays readable and copyable, and
              sending from the composer still retries the chat first (`composer/store.ts`). */}
          <Button variant="ghost" size="sm" testId="send-dismiss" onClick={() => updatePending(threadId, id, { dismissed: true })}>Dismiss</Button>
        </div>
      </div>
    </Rise>
  )
}
