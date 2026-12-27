import { AttentionDot } from '../icons.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds } from '../native/layout.ts'
import { type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PermissionMode, RuntimeTask, Thread, ThreadMessageRecord, ThreadTargetState } from '../../../../packages/koko-client/src/types.ts'
import { toastProblem } from '../problems/toast.ts'
import { heldHeadline, messageSenderName, plainLine, purposeLabel } from '../../../../packages/koko-client/src/delegations.ts'
import { stripSubagents } from '../../../../packages/koko-client/src/subagents.ts'
import { useRuntimeTasks, isActiveTask } from '../dock/Activity.tsx'
import { chooseTab, setDock } from '../dock/store.ts'
import { onLiveEvent } from '../nav/live.ts'
import { useNav } from '../nav/store.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { requireThreadClient, threadClient, useApp, type StateThread } from '../state.ts'
import { awaySentence } from '../machines/away.ts'
import { loadTarget, useComposer } from '../composer/store.ts'
import { G } from '../composer/glyphs.ts'
import { useAccountsView } from '../accounts/store.ts'
import { accountAway, daemonSaysUnavailable } from '../accounts/limit.ts'
import { AccountAwayCard, LimitRecovery } from './AccountCards.tsx'
import { Para, muted } from '../transcript/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Tip } from '../nav/overlay.tsx'
import { Collapse, Rise } from '../motion/kit.tsx'
import { reportError } from '../transcript/store.ts'
import { useTheme } from '../ui.tsx'
import { useControls } from '../kit/controls.ts'
import { PanelEnter, PanelPresence } from './Panel.tsx'
import { heldMessageBusyAction, heldMessageError, heldMessageKey, heldMessageScope, heldMessageSpokenEntries, offerHeldMessageAsk, offerHeldMessageBusy, offerHeldMessageDone, offerHeldMessageError, subscribeHeldMessageSpoken } from './heldMessageSpoken.ts'
import { useHeldMessageSpoken } from './useHeldMessageSpoken.ts'
import { machineHub, useMachines } from '../machines/index.ts'

/** Pending permission mode that differs from the current thread mode (or targets another agent/account). */
export function pendingPermissionMode(
  thread: Pick<Thread, 'provider' | 'permission_mode'> | null | undefined,
  target: ThreadTargetState | null | undefined,
): PermissionMode | null {
  const changed = !!target && !!thread && (target.target.provider.kind !== thread.provider.kind || target.target.provider.instance !== thread.provider.instance)
  const effectiveMode = target?.effective_permission_mode ?? thread?.permission_mode
  return target?.pending_permission_mode && (changed || !effectiveMode || target.pending_permission_mode !== effectiveMode)
    ? target.pending_permission_mode
    : null
}

function ActivityBody({ children, testId }: { children: ReactNode; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', padding: 8, paddingLeft: 14, paddingRight: 14, borderBottomWidth: 1, borderColor: t.borderLight, minWidth: 0 }}>{children}</div>
}
export function showDock(threadId: string, tab: 'agents' | 'activity') { chooseTab(threadId, tab); setDock(threadId, { open: true }) }

function heldOwnerMachineId(machineId?: string): string | undefined {
  if (machineId) return machineId
  try { return machineHub().localMachineId } catch { return undefined }
}

const EMPTY_HELD_ANNOUNCE: ReadonlySet<string> = new Set()

export function useRequestActivity(threadId: string | null) {
  const liveChildren = useNav(s => s.children)
  const thread = useApp(s => s.open.thread)
  const selectedMachineId = useApp(s => s.selectedId === threadId ? s.selectedMachineId : undefined)
  useMachines()
  const localMachineId = heldOwnerMachineId(undefined)
  const machineId = threadId ? heldOwnerMachineId(selectedMachineId ?? (thread?.id === threadId ? (thread as { machineId?: string }).machineId : undefined)) : undefined
  // Held rows belong to one machine plus thread. The same pane can switch
  // to an identical thread id on another machine, and the old rows, their
  // expansion, and their arrival baseline must not leak across that switch.
  const scope = threadId ? heldMessageScope(machineId, threadId) : ''
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [heldState, setHeldState] = useState<{ scope: string; rows: ThreadMessageRecord[]; announce: ReadonlySet<string> }>({ scope: '', rows: [], announce: new Set() })
  const [childrenState, setChildrenState] = useState<{ scope: string; rows: Thread[] }>({ scope: '', rows: [] })
  // The first completed load for this scope is the silent baseline, even
  // when it is empty. This hook stays mounted while the panel is hidden,
  // so an arrival from empty, or after the last row leaves, still speaks.
  // Switching away and back remounts or rescopes it, so rows already
  // there on the next open stay silent.
  const heldBaseline = useRef<{ scope: string; known: Set<string>; announce: Set<string> } | null>(null)
  const held = heldState.scope === scope ? heldState.rows : []
  const announceHeld = heldState.scope === scope ? heldState.announce : EMPTY_HELD_ANNOUNCE
  const loadedChildren = childrenState.scope === scope ? childrenState.rows : []
  const setHeld = useCallback((update: (rows: ThreadMessageRecord[]) => ThreadMessageRecord[]) => {
    if (scopeRef.current !== scope) return
    setHeldState(previous => previous.scope === scope ? { ...previous, rows: update(previous.rows) } : previous)
  }, [scope])
  const setChildren = useCallback((update: (rows: Thread[]) => Thread[]) => {
    if (scopeRef.current !== scope) return
    setChildrenState(previous => ({ scope, rows: update(previous.scope === scope ? previous.rows : []) }))
  }, [scope])
  const { tasks } = useRuntimeTasks(threadId ?? '')
  const target = useComposer(d => d.target?.threadId === threadId ? d.target.state : null)
  useEffect(() => {
    const owner = activeEnvironment()
    let client: ReturnType<typeof threadClient> = null
    try { client = threadClient(threadId, machineId) } catch { /* that machine is offline */ }
    if (!client || !threadId) return
    let alive = true, generation = 0
    const loadHeld = () => { const version = ++generation; void client.call('threads.messages.list', { thread_id: threadId, states: ['held'] }).then(r => {
      if (!alive || owner !== activeEnvironment() || version !== generation) return
      const rows = r.messages.filter(m => m.to_thread_id === threadId)
      let baseline = heldBaseline.current
      if (!baseline || baseline.scope !== scope) {
        baseline = { scope, known: new Set(rows.map(m => m.id)), announce: new Set() }
        heldBaseline.current = baseline
      } else {
        for (const row of rows) if (!baseline.known.has(row.id)) { baseline.known.add(row.id); baseline.announce.add(row.id) }
      }
      setHeldState({ scope, rows, announce: new Set(baseline.announce) })
    }).catch(e => { if (alive && owner === activeEnvironment()) reportError('Unable to load held messages', e) }) }
    loadHeld()
    // Children are on their parent's machine and open there.
    const machine = machineId && machineId !== localMachineId ? machineId : undefined
    void client.call('threads.list', { parent_thread_id: threadId }).then(r => { if (alive && owner === activeEnvironment()) setChildren(() => machine ? r.threads.map(child => ({ ...child, machineId: machine })) : r.threads) }).catch(() => {})
    const update = (e: import('../../../../packages/koko-client/src/types.ts').ThreadEvent) => {
      if (e.thread_id === threadId && e.kind.startsWith('thread_message_')) loadHeld()
      if ((e.kind === 'thread_created' || e.kind === 'thread_updated') && e.thread.parent_thread_id === threadId) setChildren(rows => [...rows.filter(t => t.id !== e.thread.id), machine ? { ...e.thread, machineId: machine } : e.thread])
      if (e.kind === 'thread_archived') setChildren(rows => rows.filter(t => t.id !== e.thread_id))
    }
    const off = machine ? machineHub().onMachineEvent((source, event) => { if (source === machine) update(event) }) : onLiveEvent(update)
    return () => { alive = false; off() }
  }, [threadId, machineId, localMachineId, scope, setChildren])
  useEffect(() => { if (threadId) void loadTarget(threadId, machineId) }, [threadId, machineId, thread?.status])
  const children = useMemo(() => {
    const merged = new Map(loadedChildren.filter(c => c.parent_thread_id === threadId).map(c => [c.id, c]))
    for (const child of Object.values(liveChildren)) if (child.parent_thread_id === threadId && (machineId === localMachineId ? !(child as { machineId?: string }).machineId || (child as { machineId?: string }).machineId === machineId : (child as { machineId?: string }).machineId === machineId)) merged.set(child.id, child)
    return [...merged.values()].filter(c => c.status !== 'archived')
  }, [loadedChildren, liveChildren, threadId, machineId, localMachineId])
  const helpers = useMemo(() => children.filter(c => !c.subagent && !c.delegation), [children])
  const turnRunning = thread?.status === 'running' || thread?.status === 'awaiting-approval'
  const turnId = useApp(s => {
    if (!turnRunning || !children.length) return null
    for (let i = s.open.blocks.length - 1; i >= 0; i--) {
      const block = s.open.blocks[i]
      if ('turnId' in block) return block.turnId
    }
    return null
  })
  const strip = useMemo(() => stripSubagents(children, { turnRunning, turnId }), [children, turnRunning, turnId])
  const active = useMemo(() => tasks.filter(task => isActiveTask(task) && (!strip || task.kind !== 'agent')), [tasks, strip])
  // Between turns, a thread whose account isn't usable on its machine asks what to do; it never switches on its own.
  const accounts = useAccountsView()
  const own = thread && thread.id === threadId && !thread.subagent && !turnRunning && !target?.quota_limited ? thread : null
  const awayMachine = machineId ?? accounts.primaryId
  const awayFeatures = accounts.machines.find((m) => m.machineId === awayMachine)?.features
  const away = own ? accountAway(accounts.machines, accounts.groups, awayMachine, target?.target.provider ?? own.provider, daemonSaysUnavailable(target, awayFeatures)) : null
  const pendingPermission = pendingPermissionMode(thread, target)
  return { held, setHeld, announceHeld, helpers, strip, active, target, thread, away, machineId, visible: !!(held.length || helpers.length || strip || active.length || pendingPermission || target?.quota_limited || away) }
}

/** Outside the request stack's visibility gate: the last held row leaving must not unmount its result. */
export function HeldMessageAnnouncer({ threadId, data }: { threadId: string; data: ReturnType<typeof useRequestActivity> }) {
  useMachines()
  const machineId = data.machineId ?? (data.thread?.id === threadId ? (data.thread as { machineId?: string }).machineId : undefined)
  const spoken = useHeldMessageSpoken(heldMessageScope(heldOwnerMachineId(machineId), threadId))
  return <div testId="held-message-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

export function ActivityPanels({ threadId, data }: { threadId: string; data: ReturnType<typeof useRequestActivity> }) {
  const { held, setHeld, announceHeld, target, thread, away } = data
  const t = useTheme()
  const changed = !!target && !!thread && (target.target.provider.kind !== thread.provider.kind || target.target.provider.instance !== thread.provider.instance)
  const effectiveMode = target?.effective_permission_mode ?? thread?.permission_mode
  const pendingMode = pendingPermissionMode(thread, target)
  const shownModeRef = useRef<{ threadId: string; mode: PermissionMode } | null>(null)
  if (pendingMode) shownModeRef.current = { threadId, mode: pendingMode }
  const shownMode = pendingMode ?? (shownModeRef.current?.threadId === threadId ? shownModeRef.current.mode : null)
  useMachines()
  const machineId = data.machineId ?? (thread?.id === threadId ? (thread as { machineId?: string }).machineId : undefined)
  // Name this computer explicitly. An unset machine would let an identical
  // thread id on another machine claim the client, sender, and spoken scope.
  const heldMachineId = heldOwnerMachineId(machineId)
  const [busy, setBusy] = useState<'apply' | 'cancel' | null>(null)
  const runPermissionAction = (kind: 'apply' | 'cancel', errorTitle: string, run: (client: ReturnType<typeof requireThreadClient>) => Promise<unknown>) => {
    setBusy(kind)
    const owner = activeEnvironment()
    let client: ReturnType<typeof requireThreadClient>
    try { client = requireThreadClient(threadId, heldMachineId) }
    catch (e) { setBusy(null); reportError(errorTitle, e); return }
    void run(client)
      .then(() => { if (owner === activeEnvironment()) return loadTarget(threadId, heldMachineId) })
      .catch(e => { if (owner === activeEnvironment()) reportError(errorTitle, e) })
      .finally(() => setBusy(null))
  }
  const applyPending = () => runPermissionAction('apply', 'Unable to apply permissions', client => client.call('threads.permissions.apply', { thread_id: threadId }))
  const cancelPending = () => {
    if (!effectiveMode) return
    runPermissionAction('cancel', 'Unable to cancel permission change', client => client.call('threads.update', { thread_id: threadId, permission_mode: effectiveMode }))
  }
  return <>
    <PanelPresence show={!!pendingMode}><PanelEnter><ActivityBody testId="permission-change-panel"><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <Para color={t.textSecondary} size={12} style={{ flexGrow: 1 }}>{`${changed ? 'Selected agent uses' : 'Permissions change to'} ${shownMode === 'full-access' ? 'Full access' : shownMode} ${changed ? 'with your next message.' : 'after this turn.'}`}</Para>
      {!changed && <Button variant="primary" size="sm" testId="permission-apply" disabled={busy !== null} onClick={applyPending}>Stop and apply now</Button>}
      {!changed && effectiveMode && (
        <Tip label="Cancel permission change" side="top" size={24}>
          <IconButton
            size="sm"
            icon={G.x}
            glyph={12}
            label="Cancel permission change"
            testId="permission-cancel"
            disabled={busy !== null}
            onClick={cancelPending}
          />
        </Tip>
      )}
    </div></ActivityBody></PanelEnter></PanelPresence>
    <PanelPresence show={!!target?.quota_limited && !!thread}>{thread && <LimitRecovery thread={thread} />}</PanelPresence>
    <PanelPresence show={!!away && !!thread}>{thread && away && <AccountAwayCard thread={thread} away={away} />}</PanelPresence>
    <PanelPresence key={heldMessageScope(heldMachineId, threadId)} show={held.length > 0}><PanelEnter><HeldMessages key={heldMessageScope(heldMachineId, threadId)} messages={held} announce={announceHeld ?? EMPTY_HELD_ANNOUNCE} machineId={heldMachineId} localMachineId={heldOwnerMachineId(undefined)} onDone={id => setHeld(items => items.filter(m => m.id !== id))} /></PanelEnter></PanelPresence>
  </>
}

export async function controlSubagent(thread: StateThread, action: 'stop' | 'background') {
  try { await requireThreadClient(thread.id, thread.machineId).call(action === 'stop' ? 'tasks.stop' : 'tasks.background', { thread_id: thread.id }) }
  catch (e) { reportError(`Unable to ${action === 'stop' ? 'stop subagent' : 'run in background'}`, e) }
}

/** Background tasks the tray can stop: still running, and the harness can stop them. */
export const stoppableTasks = (tasks: readonly RuntimeTask[]) => tasks.filter(task => isActiveTask(task) && task.status !== 'stopping' && task.capabilities.stop)

/** `tasks.stop` for one background task. `true` once the daemon took the request. */
export async function stopRuntimeTask(task: RuntimeTask): Promise<boolean> {
  try { await requireThreadClient(task.thread_id).call('tasks.stop', { thread_id: task.thread_id, task_id: task.id }); return true }
  catch (e) { toastProblem(e, { action: 'stop that task' }); return false }
}
// Measure visible rows so a short card has no blank tail; long held-message
// lists still mount only the rows inside the capped viewport.
function HeldMessages({ messages, announce, machineId, localMachineId, onDone }: { messages: ThreadMessageRecord[]; announce: ReadonlySet<string>; machineId?: string; localMachineId?: string; onDone: (id: string) => void }) {
  const [heights, setHeights] = useState<Record<string, number>>({})
  const measure = useCallback((id: string, height: number) => setHeights(previous => previous[id] === height ? previous : { ...previous, [id]: height }), [])
  // Arrival is decided by the hook baseline, not by this panel mounting:
  // the panel unmounts when the list empties. Rows there at the baseline,
  // and rows a scroll brings back, paint plainly and stay silent.
  const seen = useRef<Set<string> | null>(null)
  seen.current ??= new Set(messages.filter(message => !announce.has(message.id)).map(message => message.id))
  return <virtual-list testId="held-messages-panel" style={{ width: '100%', height: Math.min(256, messages.reduce((total, message) => total + (heights[message.id] ?? 56), 0)) }}>{messages.map(message => <MeasuredHeldRow key={message.id} message={message} machineId={machineId} localMachineId={localMachineId} announce={announce.has(message.id)} seen={seen.current!} onDone={() => onDone(message.id)} onHeight={measure} />)}</virtual-list>
}
function MeasuredHeldRow({ message, machineId, localMachineId, announce, seen, onDone, onHeight }: { message: ThreadMessageRecord; machineId?: string; localMachineId?: string; announce: boolean; seen: Set<string>; onDone: () => void; onHeight: (id: string, height: number) => void }) {
  const renderer = useGpuixRequired(), ref = useRef<PublicInstance>(null)
  const [play] = useState(() => announce && !seen.has(message.id))
  useEffect(() => { seen.add(message.id) }, [seen, message.id])
  useEffect(() => ref.current ? observeElementBounds(renderer, ref.current.id, event => { if (event.rect) onHeight(message.id, Math.ceil(event.rect.height)) }) : undefined, [renderer, message.id, onHeight])
  return <div ref={ref} style={{ display: 'flex', flexDirection: 'column', width: '100%' }}><Rise kind="row" play={play}><HeldRow message={message} machineId={machineId} localMachineId={localMachineId} announceAsk={announce} onDone={onDone} /></Rise></div>
}
const HeldRow = memo(function HeldRow({ message, machineId, localMachineId, announceAsk, onDone }: { message: ThreadMessageRecord; machineId?: string; localMachineId?: string; announceAsk: boolean; onDone: () => void }) {
  const t = useTheme(); const c = useControls(); const [expanded, setExpanded] = useState(false)
  const sender = useApp(s => s.threads.find(t => t.id === message.from_thread_id && (machineId === localMachineId ? !t.machineId || t.machineId === machineId : t.machineId === machineId))?.title)
  const name = messageSenderName({ from_thread_id: message.from_thread_id, from_title: sender ?? '' })
  const headline = heldHeadline(name, message.purpose)
  const key = heldMessageKey(machineId, message.to_thread_id, message.id)
  useSyncExternalStore(subscribeHeldMessageSpoken, heldMessageSpokenEntries, heldMessageSpokenEntries)
  const busy = heldMessageBusyAction(key) !== null
  const error = heldMessageError(key)
  // Only a live arrival speaks. Rows already there on open stay silent,
  // and the shared store claims the line once across panes.
  useEffect(() => { if (announceAsk) offerHeldMessageAsk(key, `${headline}. ${purposeLabel(message.purpose)}. Dismiss or Deliver.`) }, [announceAsk, key, headline, message.purpose])
  const act = async (deliver: boolean) => {
    if (!offerHeldMessageBusy(key, deliver ? 'deliver' : 'dismiss', deliver ? 'Delivering message.' : 'Dismissing message.')) return
    try {
      await requireThreadClient(message.to_thread_id, machineId).call(deliver ? 'threads.messages.deliver' : 'threads.messages.dismiss', { message_id: message.id })
      offerHeldMessageDone(key, deliver ? 'Message delivered.' : 'Message dismissed.')
      onDone()
    } catch(e) { offerHeldMessageError(key, awaySentence(e) ?? problemSentence(e, { action: deliver ? 'deliver the message' : 'dismiss the message' })) }
  }
  return <ActivityBody testId={`held-message-${message.id}`}><div style={{ display: 'flex', gap: 8 }}><AttentionDot variant={t.variant} slot={14} testId={`held-attention-${message.id}`} /><div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}><div testId={`held-expand-${message.id}`} role="button" tabIndex={0} aria-expanded={expanded} aria-label={`${headline}. ${expanded ? 'Show less' : 'Show more'}`} onClick={() => setExpanded(!expanded)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); setExpanded(!expanded) } }} style={{ display: 'flex', alignSelf: 'flex-start', maxWidth: '100%', cursor: 'pointer', borderRadius: 6, marginLeft: -4, paddingLeft: 4, paddingRight: 4, hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}><Para color={t.text} size={12} weight={500}>{headline}</Para></div><Para color={muted(t)} size={12} style={{ lineClamp: expanded ? 8 : 2 }}>{expanded ? message.body : plainLine(message.body, 200)}</Para><Collapse open={expanded}><Para color={muted(t)} size={11}>{`${purposeLabel(message.purpose)}${message.held_reason ? ` · ${message.held_reason}` : ''}`}</Para></Collapse></div><Button variant="ghost" size="sm" testId={`held-dismiss-${message.id}`} disabled={busy} onClick={() => void act(false)}>Dismiss</Button><Button variant="primary" size="sm" testId={`held-deliver-${message.id}`} disabled={busy} onClick={() => void act(true)}>Deliver</Button></div>{error && <Para color={t.red} size={11}>{error}</Para>}</ActivityBody>
})
