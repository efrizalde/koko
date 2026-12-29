// Requests that wait on the reader, stacked on the composer like the desktop's
// `ComposerPanelStack` (`views/Thread.tsx`): tool approvals with their
// consent variants, blocking user-input questions (`UserInputPanel`,
// `QuestionSteps`) and non-blocking async questions (`AsyncQuestionPanel`).
// Copy, choices and the RPCs (`approvals.respond`, `threads.answer`,
// `threads.interrupt`) are the desktop's.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { planProgress, planReader } from '../../../../packages/koko-client/src/plan.ts'
import { latestConversationTurnId, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { expiredQuestion, questionDeadline } from '../../../../packages/koko-client/src/requestCards.ts'
import { isUserInput, connectorApproval } from '../../../../packages/koko-client/src/userInput.ts'
import { isElementPick, pickRequestInput } from '../../../../packages/koko-client/src/pickRequest.ts'
import { secretRequestInput } from '../../../../packages/koko-client/src/secretRequest.ts'
import { briefProposalInput, leadGitCardInput, noteChangesProposalInput, settingsProposalInput } from '../../../../packages/koko-client/src/coordinatorCards.ts'
import type { ApprovalRequest, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { PanelEnter, PanelPresence } from '../requests/Panel.tsx'
import { SecretRequestPanel } from '../requests/Secret.tsx'
import { ProvisionRequestPanel } from '../requests/Provision.tsx'
import { provisionCardInput } from '../../../../packages/koko-client/src/provision.ts'
import { isVisualAnswerCard, useVisualAnswerStub, VisualAnswerStub } from '../requests/VisualAnswer.tsx'
import { PickRequestPanel } from '../requests/Pick.tsx'
import { ActivityPanels, HeldMessageAnnouncer, useRequestActivity } from '../requests/Activity.tsx'
import { ComposerTray, trayVisible } from '../requests/ComposerTray.tsx'
import { PlanStrip } from '../requests/PlanStrip.tsx'
import { loadQueue, useComposer } from '../composer/store.ts'
import { CoordinatorCard, TidyNotesCard } from '../coordinator/Cards.tsx'
import { useTidyOffer } from '../coordinator/tidy.ts'
import { ApprovalCard } from '../requests/ApprovalCard.tsx'
import { AsyncQuestionPanel, UserInputPanel } from '../requests/Question.tsx'
import { ExpiredAnswersAnnouncer, ExpiredAnswersNotice } from '../requests/ExpiredNotice.tsx'
import { clearQuestionDraft, useQuestionDrafts } from '../requests/questionDrafts.ts'
import { isRowCard } from '../requests/actions.ts'
import { loginRequestInput, permissionRequestInput, promptRequestInput } from '../../../../packages/koko-client/src/requestCards.ts'
import { LoginRequestPanel } from '../requests/Login.tsx'
import { PromptRequestPanel } from '../requests/Prompt.tsx'
import { PermissionRequestPanel } from '../requests/Permission.tsx'
import { actOnRequest, useRequestProgress } from '../requests/progress.ts'
import { forgetCardHold, holdTitle, useCardHold } from '../requests/typingGuard.ts'
import { useSchedules, useProposalFeed } from '../schedules/store.ts'
import { waitingSchedule, scheduleHoldId, scheduleTitle } from '../requests/scheduleProposal.ts'
import { ScheduleCard } from '../requests/ScheduleCard.tsx'
import { HeldHint, TypingHint } from '../requests/TypingHint.tsx'
import { collapseRequest, expandRequest, forgetCollapsedRequest, useCollapsedRequest } from '../requests/collapse.ts'
import { CollapsedRequestBar, HideRequestControl } from '../requests/CollapsedBar.tsx'
import { focusCard } from '../requests/ui.ts'
import { threadProvider } from '../requests/actions.ts'
import { threadSyncKey, useApp, usePaneAccess } from '../state.ts'
import { WorkCapsules } from '../composer/WorkCapsules.tsx'
import { workCapsules } from '../composer/workCapsules.ts'
import { showDialog } from '../dialogs/store.ts'
import { openEnvironmentPanel } from '../environment/store.ts'
import { ThemeScope, useTheme } from '../ui.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, frostQuietTheme, useGlass } from '../platform/glass.ts'

const EMPTY: never[] = []
/** `--composer-radius` (1.2rem). */
const RADIUS = 14

/** Whether the first pending request replaces the composer input (`hideInput`) once it is shown: not while the reader is
 *  typing, when it waits for a pause (`requests/typingGuard.ts`). */
export function useBlockingRequest(): boolean {
  const approval = useApp((s) => (s.selectedId ? s.open.pendingApprovals[0] ?? null : null))
  const phase = useRequestProgress(approval?.id ?? '')?.phase
  const takes = !!approval && takesComposer(approval, phase)
  const held = useCardHold(takes ? approval.id : null)
  // A card the reader folded away to read (`collapse.ts`) gives the composer back until it is shown again.
  const collapsed = useCollapsedRequest(approval?.id)
  return takes && !held && !collapsed
}

const takesComposer = (a: ApprovalRequest, phase?: string) => (isUserInput(a) && !connectorApproval(a)) || ownForm(a, phase)

/** Cards that are their own closed form: the secret and password prompts, a pick of a file, image or window (an element pick is
 *  a choice card and keeps the composer), the Coordinator's proposals, and the sign-in card while it takes a pasted code. */
const closedPick = (a: ApprovalRequest) => { const pick = pickRequestInput(a); return !!pick && !isElementPick(pick.kind) }
const ownForm = (a: ApprovalRequest, phase?: string) =>
  !!secretRequestInput(a) || !!provisionCardInput(a) || !!promptRequestInput(a) || closedPick(a) || !!briefProposalInput(a) || !!settingsProposalInput(a) || !!noteChangesProposalInput(a) || (phase === 'paste_code' && !!loginRequestInput(a))

/** The open thread's pending approval or question, or nothing. */
export function ThreadRequests() {
  const threadId = useApp((s) => s.selectedId)
  const pane = usePaneAccess()
  const machineId = useApp((s) => s.selectedMachineId)
  const holder = useApp(s => s.status === 'open' && s.selectedId ? s.selectedMachineId ?? '' : null)
  const ready = useProposalFeed(pane.frozen ? null : holder)
  // Identical thread ids on different machines are different stacks:
  // activity, held rows, and card state must not carry across the switch.
  return threadId ? <RequestStack key={`${machineId ?? ''}\0${threadId}`} threadId={threadId} machineId={machineId} holder={ready ? holder : null} /> : null
}

function RequestStack({ threadId, machineId, holder }: { threadId: string; machineId?: string; holder: string | null }) {
  const pane = usePaneAccess()
  const pending = useApp((s) => s.open.pendingApprovals ?? EMPTY)
  const questions = useApp((s) => s.open.pendingQuestions ?? EMPTY)
  const running = useApp((s) => s.open.thread?.status === 'running' || s.open.thread?.status === 'awaiting-approval')
  const queued = useComposer((d) => d.queued[threadId] ?? EMPTY)
  const queuedHold = useComposer((d) => d.queuedHolds[threadId] ?? null)
  // A model switch can hold or release a queued image message; re-read the
  // queue (and its blocked reasons) when the thread's model changes.
  const model = useApp((s) => s.open.thread?.id === threadId ? `${s.open.thread.provider.kind}:${s.open.thread.model ?? ''}` : '')
  useEffect(() => {
    if (!pane.frozen) void loadQueue(threadId)
  }, [threadId, running, pane.frozen, model])
  const first = pending[0] ?? null
  // A waiting visual is answered under its figure; it takes this slot only while the figure is out of view.
  const stub = useVisualAnswerStub(first)
  const arrived = first && isVisualAnswerCard(first) && !stub ? null : first
  const phase = useRequestProgress(arrived?.id ?? '')?.phase
  // A card that would take the composer waits while the reader types: the hint stands in for it until they pause.
  const takes = !!arrived && takesComposer(arrived, phase)
  const held = useCardHold(takes ? arrived.id : null)
  const approval = held ? null : arrived
  // The reader may fold the waiting card to a bar to read the transcript; the card stays mounted, so a partial answer survives.
  const writable = useApp(({ open: { thread }, status }) => status === 'open' && thread?.id === threadId &&
    thread.status !== 'archived' && !thread.read_only && !thread.moved && !thread.inbound && !thread.subagent)
  const proposal = useSchedules(s => writable && holder !== null && !first && !questions.length
    ? waitingSchedule(s.schedules, threadId, holder) : null)
  const scheduleId = proposal ? scheduleHoldId(pane.id, threadId) : null
  const waiting = useCardHold(scheduleId)
  useEffect(() => () => { if (scheduleId) forgetCardHold(scheduleId) }, [scheduleId])
  const currentId = approval?.id ?? questions[0]?.id ?? scheduleId
  const collapsed = useCollapsedRequest(currentId)
  useEffect(() => () => { if (currentId) forgetCollapsedRequest(currentId) }, [currentId])
  useCardHoldEffects(arrived, held || collapsed)
  const activity = useRequestActivity(threadId)
  // Subagents, background tasks, helpers and queued follow-ups share one tray (`ComposerTray`) in this surface.
  const tray = { threadId, subagents: activity.strip?.rows ?? EMPTY, tasks: activity.active, helpers: activity.helpers, queued, queuedHold }
  const showTray = trayVisible(tray)
  const request = !!(approval || questions[0] || (proposal && !waiting))
  // The turn's own checklist, once it is a list. A plan the running turn has not touched belongs to earlier work, and a
  // request takes the reader's attention until it is answered.
  const readPlan = useMemo(planReader, [])
  const plan = useApp(s => {
    if (!running || s.open.thread?.id !== threadId) return null
    const plan = readPlan(s.open.blocks)
    return plan && plan.steps.length > 1 && plan.turnId === latestConversationTurnId(s.open.blocks) ? plan : null
  })
  const steps = plan?.steps ?? null
  const showPlan = !!steps && !request && !held && !waiting
  // Work capsules (#292): the goal, and the plan while its strip is gone and
  // steps remain. Tasks and the queue keep their footer toggle, so they get
  // no capsule. Opening a capsule opens the surface that already holds it:
  // the goal editor, or thread details with its Tasks section.
  const goal = useApp(s => s.open.thread?.id === threadId ? s.open.goal : null)
  const latestPlan = useApp(s => s.open.thread?.id === threadId ? readPlan(s.open.blocks) : null)
  const planCounts = planProgress(latestPlan?.steps ?? [])
  const capsules = workCapsules({
    goalText: goal?.text ?? null, goalPaused: !!goal?.paused,
    planDone: planCounts.done, planTotal: planCounts.total, planShowing: showPlan,
  })
  const openCapsule = (kind: 'goal' | 'plan') => {
    if (kind === 'goal') showDialog({ kind: 'goal', threadId, ...(machineId ? { machineId } : {}) })
    else openEnvironmentPanel(threadId, false, threadSyncKey(threadId, machineId))
  }
  // The Coordinator's offer to tidy outdated notes: a card above the composer while nothing else waits on the reader.
  const projectId = useApp((s) => s.open.thread?.id === threadId ? s.open.thread.coordinator_project_id : null)
  const [tidy, setTidy] = useTidyOffer(projectId, machineId)
  const showTidy = !!projectId && !!tidy?.offer && !request && !held && !waiting
  // Questions a restart cut off, in transcript order; saved typed answers get one restore notice.
  const drafts = useQuestionDrafts()
  const hasDraft = useMemo(() => Object.values(drafts).some(d => d.threadId === threadId), [drafts, threadId])
  const selectApprovals = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenSig = ''
    let seenValue: { expiredKeys: string[]; clearIds: string[] } = { expiredKeys: [], clearIds: [] }
    return (s: { open: { blocks: Block[] } }) => {
      const blocks = s.open.blocks
      if (!hasDraft || blocks === seenBlocks) return seenValue
      seenBlocks = blocks
      const expiredKeys: string[] = []
      const clearIds: string[] = []
      for (const block of blocks) {
        if (block.kind !== 'approval') continue
        if (expiredQuestion(block.approval, block.decision)) expiredKeys.push(block.approval.id)
        else if (block.decision) clearIds.push(block.approval.id)
      }
      const sig = `${expiredKeys.join(',')}|${clearIds.join(',')}`
      if (sig === seenSig) return seenValue
      seenSig = sig
      seenValue = { expiredKeys, clearIds }
      return seenValue
    }
  }, [hasDraft])
  const { expiredKeys, clearIds } = useApp(selectApprovals)
  // A question resolved any other way (answered elsewhere, auto-answered, turn ended) leaves no restore behind.
  useEffect(() => {
    for (const id of clearIds) {
      // A declined draft no composer took back stays for the restore notice.
      if (drafts[id]?.threadId === threadId && !drafts[id]?.restorePending) clearQuestionDraft(id)
    }
  }, [clearIds, drafts, threadId])
  const showExpired = expiredKeys.some((key) => drafts[key]?.threadId === threadId) || Object.values(drafts).some((draft) => draft.restorePending && draft.threadId === threadId)
  const visible = !!(request || held || waiting || activity.visible || showTray || showPlan || showTidy || showExpired)
  const closed = !!approval && takesComposer(approval, phase) && !collapsed
  // A waiting visual already folds to its stub; everything else can be hidden while reading.
  const collapsible = request && !(approval && isVisualAnswerCard(approval))
  const barTitle = approval ? holdTitle(approval, threadProvider(threadId)) : proposal ? scheduleTitle : 'A question is waiting'
  const expand = () => { if (currentId) { expandRequest(currentId); queueMicrotask(() => focusCard()) } }
  return (<>
    <HeldMessageAnnouncer threadId={threadId} data={activity} />
    <ExpiredAnswersAnnouncer threadId={threadId} />
    <WorkCapsules capsules={capsules} onOpen={openCapsule} />
    <PanelPresence show={visible}>{pending.length > 1 && <QueueSlivers count={pending.length} />}<StackedPanel closed={closed}>
      {/* `t-panel-enter`: each request rises into the stack as it arrives. */}
      <ActivityPanels threadId={threadId} data={activity} />
      <PanelPresence show={showTray}><PanelEnter><ComposerTray data={tray} divided={request || showPlan} /></PanelEnter></PanelPresence>
      <PanelPresence show={showPlan}><PanelEnter>{plan && steps && <PlanStrip threadId={threadId} turnId={plan.turnId} steps={steps} />}</PanelEnter></PanelPresence>
      <PanelPresence show={showTidy}>{projectId && tidy && <PanelEnter><TidyNotesCard projectId={projectId} machineId={machineId} offer={tidy} onOffer={setTidy} /></PanelEnter>}</PanelPresence>
      <PanelPresence show={showExpired}><PanelEnter><ExpiredAnswersNotice threadId={threadId} expiredKeys={expiredKeys} /></PanelEnter></PanelPresence>
      {waiting && scheduleId && <PanelEnter><HeldHint id={scheduleId} title={scheduleTitle} /></PanelEnter>}
      {held && arrived && <PanelEnter key={`hint:${arrived.id}`}><TypingHint approval={arrived} provider={threadProvider(threadId)} /></PanelEnter>}
      {collapsed && currentId && <PanelEnter key={`collapsed:${currentId}`}><CollapsedRequestBar title={barTitle} count={approval ? pending.length : proposal ? 1 : questions.length} onExpand={expand} /></PanelEnter>}
      {collapsible && approval && !collapsed && currentId && <HideRequestControl onHide={() => collapseRequest(currentId)} />}
      {/* A password prompt always rises in, even right after a keyboard answer: a private prompt must be seen arriving.
          Folded away, the card stays mounted but unseen, so a half-typed answer is still there when it returns. */}
      {request && <div style={{ display: 'flex', flexDirection: 'column', width: '100%', ...(collapsed ? { height: 0, overflow: 'hidden', pointerEvents: 'none' } as const : {}) }}><PanelEnter key={currentId} always={!!approval && !!promptRequestInput(approval)}>
        {proposal && scheduleId ? <ScheduleCard key={proposal.id} schedule={proposal} onHide={() => collapseRequest(scheduleId)} collapsed={collapsed} /> : approval ? (
          <ApprovalRequestCard threadId={threadId} approval={approval} count={pending.length} />
        ) : (
          <AsyncQuestionPanel threadId={threadId} request={questions[0]!} count={questions.length} onHide={() => collapseRequest(questions[0]!.id)} />
        )}
      </PanelEnter></div>}
    </StackedPanel></PanelPresence>
  </>)
}

/** While a card is unseen — held for a typing pause, or folded away while the reader reads: its question deadline does not
 *  run (it starts when the card is shown), and the hold is forgotten with the card. */
function useCardHoldEffects(approval: ApprovalRequest | null, unseen: boolean) {
  const id = approval?.id
  const timed = !!approval && !!questionDeadline(approval)
  useEffect(() => {
    if (!id || !unseen || !timed) return
    void actOnRequest(id, 'pause').catch(() => { /* an older daemon: the countdown keeps running */ })
    return () => { void actOnRequest(id, 'resume').catch(() => { /* resolved meanwhile */ }) }
  }, [id, unseen, timed])
  useEffect(() => () => { if (id) forgetCardHold(id) }, [id])
}

/** Sheets peeking out above the card while more requests wait: two at most, behind the one on top. */
function QueueSlivers({ count }: { count: number }) {
  const t = useTheme()
  const g = useGlass()
  const border = g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)'
  const fill = frostFill(g, 'composer', t.popover, 'frostStacked')
  const sliver = (width: string, opacity: number) => (
    <div testId="request-sliver" style={{ alignSelf: 'center', width, height: 5, marginBottom: -1, flexShrink: 0, opacity, backgroundColor: fill, borderWidth: 1, borderBottomWidth: 0, borderColor: border, borderTopLeftRadius: 10, borderTopRightRadius: 10 }} />
  )
  return <>{count > 2 && sliver('84%', 0.45)}{sliver('88.7%', 0.7)}</>
}

/** A separate card above the input. A collapsed activity tray stays mounted for its footer toggle. */
export function StackedPanel({ children, closed }: { children: ReactNode; closed: boolean }) {
  const [empty, setEmpty] = useState(false)
  const t = useTheme()
  const g = useGlass()
  const border = g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)'
  const fill = frostFill(g, 'composer', t.popover, 'frostStacked')
  return (
    <div
      testId="thread-request"
      onLayout={event => { if (event.height !== undefined) setEmpty(event.height <= 2) }}
      backdrop={frostBackdrop(g, 'composer', RADIUS - 1)}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        alignSelf: 'center',
        marginBottom: closed || empty ? 0 : 6,
        backgroundColor: fill,
        borderWidth: empty ? 0 : 1,
        borderColor: border,
        borderTopLeftRadius: RADIUS - 1,
        borderTopRightRadius: RADIUS - 1,
        borderBottomLeftRadius: RADIUS - 1,
        borderBottomRightRadius: RADIUS - 1,
      }}
    >
      {!empty && <GlassEdge radius={RADIUS - 1} color={g.frostHighlight} />}
      {/* Quiet text (counters, hints, placeholders, disabled buttons) stays readable on the frost at the glass floor. */}
      <ThemeScope theme={frostQuietTheme(t, g, fill)}>{children}</ThemeScope>
    </div>
  )
}

function ApprovalRequestCard({ threadId, approval, count }: { threadId: ThreadId; approval: ApprovalRequest; count: number }) {
  if (isVisualAnswerCard(approval)) return <VisualAnswerStub approval={approval} count={count} />
  const pick = pickRequestInput(approval)
  if (pick) return <PickRequestPanel approval={approval} input={pick} count={count} />
  const secret = secretRequestInput(approval)
  if (secret) return <SecretRequestPanel approval={approval} input={secret} count={count} />
  const provision = provisionCardInput(approval)
  if (provision) return <ProvisionRequestPanel approval={approval} input={provision} count={count} threadId={threadId} />
  if (briefProposalInput(approval) || settingsProposalInput(approval) || noteChangesProposalInput(approval) || leadGitCardInput(approval)) return <CoordinatorCard approval={approval} count={count} />
  const login = loginRequestInput(approval)
  if (login) return <LoginRequestPanel approval={approval} input={login} count={count} threadId={threadId} />
  const prompt = promptRequestInput(approval)
  if (prompt) return <PromptRequestPanel approval={approval} input={prompt} count={count} threadId={threadId} />
  const permission = permissionRequestInput(approval)
  if (permission) return <PermissionRequestPanel approval={approval} input={permission} count={count} threadId={threadId} />
  if (isRowCard(approval)) return <ApprovalCard threadId={threadId} approval={approval} count={count} />
  return <UserInputPanel approval={approval} count={count} />
}
