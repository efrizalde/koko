import { problemSentence } from './problems/sentence.ts'
import { threadLeaveBlocked } from './dock/leaveGuard.ts'
import { activeEnvironment, environmentEndpoint, prepareLocalDaemonStartup } from './shell/environment.ts'
import { machineHub } from './machines/index.ts'
import { orNullWhenAway, useMachineLive } from './machines/away.ts'
import { OfflineError } from '../../../packages/koko-client/src/machineClient.ts'
import { machineNameOf } from './problems/describe.ts'
import { openOwner } from './machines/openOwner.ts'
import { ListMerger, byPinnedThenNewest, type GoneCopy, type StateThread } from './machines/merged.ts'
import { scopedKey } from '../../../packages/koko-client/src/machineMerge.ts'
import { createGpuixSocket } from './machines/socket.ts'
import { startupMark, traceThreadClick, traceThreadContent } from './perf/startup.ts'
import { addMemoryContext, memoryStep } from './perf/memoryLog.ts'
import { HistoryPrefetch } from './shell/historyPrefetch.ts'
import { EARLIER_HISTORY_PAGE } from '../../../packages/koko-client/src/historyPaging.ts'
import { onFrame } from './native/frame.ts'
import { isWindowVisible, onWindowVisibility } from './native/visibility.ts'
import { eventFrame } from './transcript/eventFrame.ts'
import { environmentKey } from './shell/environment.ts'
import { gpuixConfigDir } from './platform/os.ts'
import { backgroundTimers, cacheableState, transcriptCache } from './transcript/diskCache.ts'
import { openThreadStream, type OpenStream } from './transcript/openFlow.ts'
import { clearStartupIndex, disposeSyncing, forgetWarm, isCapable, learnCapable, measurePayloads, noteCachedSeq, prefetchedStates, registerStartupIndex, settleStartupIndex, startSyncing, startupIndexFor, stopSyncing, takePrefetched } from './transcript/warm.ts'
import { createThreadPrefetch, keepsRunningInBackground, sessionsToDrop } from './transcript/warmPolicy.ts'
import { createLinger } from '../../../packages/koko-client/src/threadWarmth.ts'
import { applyThreadList, hasListCursor, moreParams, refreshParams, FIRST_LIST_SETTLED_LIMIT, type ThreadListState } from '../../../packages/koko-client/src/threadListCursor.ts'
import { replayProjectPositions, replayThreadPositions, threadListChanged } from '../../../packages/koko-client/src/listReplay.ts'
import { reconcileArchivedSavedCopies } from '../../../packages/koko-client/src/transcriptCache.ts'
// App state: one daemon connection, the project and thread lists, and the open
// thread's transcript. Transport and transcript folding come from the shared
// `packages/koko-client` sources, the same ones desktop and mobile use.
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { KokoClient, type ConnectionStatus } from '../../../packages/koko-client/src/client.ts'
import {
  compactThreadState,
  emptyThreadState,
  seedFromGet,
  type Block,
  type ThreadState,
} from '../../../packages/koko-client/src/transcript.ts'
import { isChildThread, isInboundThread } from '../../../packages/koko-client/src/subagents.ts'
import type { MachineId, MethodName, ParamsOf, Project, ResultOf, Thread, ThreadActivitySummary, ThreadEvent, ThreadId } from '../../../packages/koko-client/src/types.ts'
import { mergeIntoCurrent } from '../../../packages/koko-client/src/newChat.ts'
import { newChats } from './composer/newChats.ts'
import { getNav, setNav } from './nav/store.ts'
import { OriginChildren, remoteChildStore, underParents, withRemoteChildren } from './nav/remoteChildren.ts'
import { RemoteRecordOverlay, remoteDelegationStore } from './nav/remoteDelegations.ts'

export interface AppState {
  status: ConnectionStatus
  statusDetail: string | null
  projects: Project[]
  /** The machine the user is at lists as it always did; threads of other machines carry `machineId` (`machines/merged.ts`). */
  threads: StateThread[]
  /** `null` shows the home (Draft) screen. */
  selectedId: ThreadId | null
  /** The machine that owns the selected thread; unset for the one the user is at. */
  selectedMachineId?: MachineId
  /**
   * What the home screen starts while no thread is selected (desktop
   * `selected.kind === "draft"`): a project's new thread, its coordinator, or
   * a free chat when `projectId` is unset.
   */
  draft: { projectId?: string; purpose?: 'thread' | 'coordinator'; baseBranch?: string | undefined }
  open: ThreadState
  selectedRequestId?: string
  collapsed: Record<string, boolean>
  sidebarOpen: boolean
  /** The project and thread lists have arrived at least once (the Welcome screen waits for them). */
  listsLoaded: boolean
  /** Settled threads per project the bounded list left out (`threads.list {settled_limit}`); "Show more" pages them in. */
  omitted: Record<string, number>
  /** Archived threads per project of the machine the user is at (`threads.list` `archived`); the sidebar's Archived row. */
  archivedCounts: Record<string, number>
}

let state: AppState = {
  status: 'idle',
  statusDetail: null,
  projects: [],
  threads: [],
  selectedId: null,
  draft: {},
  open: emptyThreadState(),
  collapsed: {},
  sidebarOpen: true,
  listsLoaded: false,
  omitted: {},
  archivedCounts: {},
}
const listeners = new Set<() => void>()

export interface PaneState {
  selectedId: ThreadId | null
  /** The machine that owns `selectedId`; unset for the machine the user is at. */
  machineId?: MachineId
  open: ThreadState
  selectedRequestId?: string
  draft: AppState['draft']
  generation: number
}
export const DEFAULT_PANE = 'main'
let focusedPaneId = DEFAULT_PANE
const panes = new Map<string, PaneState>([[DEFAULT_PANE, { selectedId: null, open: state.open, draft: {}, generation: 0 }]])
const PaneContext = createContext<{ id: string; snapshot?: AppState; compact?: boolean } | null>(null)
export function PaneProvider({ id, snapshot, compact, children }: { id: string; snapshot?: AppState; compact?: boolean; children: ReactNode }) {
  const inherited = useContext(PaneContext)?.compact
  const small = compact ?? inherited
  const value = useMemo(() => ({ id, snapshot, compact: small }), [id, snapshot, small])
  return createElement(PaneContext.Provider, { value }, children)
}
export function usePaneCompact() { return !!useContext(PaneContext)?.compact }
export function usePaneId() { return useContext(PaneContext)?.id ?? focusedPaneId }
export function useFrozenPane() { return !!useContext(PaneContext)?.snapshot }
export const getFocusedPaneId = () => focusedPaneId
export const getPane = (id: string) => panes.get(id)
export const getPaneIds = () => [...panes.keys()]
type CachedPaneState = {
  snapshot: Record<string, unknown> | null
  result: AppState
}
const paneStateCache = new Map<string, CachedPaneState>()

function sameShallowProps(a: Record<string, unknown>, b: object): boolean {
  const rec = b as Record<string, unknown>
  let count = 0
  for (const k in rec) {
    if (!Object.prototype.hasOwnProperty.call(rec, k)) continue
    count++
    if (!Object.prototype.hasOwnProperty.call(a, k) || a[k] !== rec[k]) return false
  }
  return count === Object.keys(a).length
}

export function getPaneState(id: string): AppState {
  const pane = panes.get(id)
  const cached = paneStateCache.get(id)
  if (cached) {
    if (!pane && !cached.snapshot) return cached.result
    if (pane && cached.snapshot && sameShallowProps(cached.snapshot, pane)) return cached.result
  }
  const result: AppState = pane
    ? { ...state, ...pane, selectedRequestId: pane.selectedRequestId, selectedMachineId: pane.machineId }
    : { ...state, selectedId: null, selectedMachineId: undefined, open: emptyThreadState(), draft: {} }
  paneStateCache.set(id, {
    snapshot: pane ? { ...pane } : null,
    result,
  })
  return result
}
/** Capture the pane at render time; async callbacks never retarget on focus changes. */
export function usePaneAccess() {
  const context = useContext(PaneContext)
  const id = context?.id ?? focusedPaneId
  return useMemo(() => ({ id, get: () => context?.snapshot ?? getPaneState(id), frozen: !!context?.snapshot }), [id, context])
}
const publication = eventFrame(flush => {
  const stop = onFrame(flush)
  const stopVisibility = onWindowVisibility(visible => { if (!visible) flush() })
  return () => { stop(); stopVisibility() }
}, () => { for (const listener of listeners) listener() })
function emit() { publication.now() }
/** Run once on the next native frame (the open timeline's `thread-content-frame`). */
const afterFrame = (run: () => void) => { const stop = onFrame(() => { stop(); run() }) }
function mirrorFocus() {
  // All derived snapshots become stale when the global state changes. A closed or
  // hidden pane may never read again, so waiting for its next read pins the old transcript.
  if (paneStateCache.size) paneStateCache.clear()
  const pane = panes.get(focusedPaneId)!
  state = { ...state, selectedId: pane.selectedId, selectedMachineId: pane.machineId, selectedRequestId: pane.selectedRequestId, open: pane.open, draft: pane.draft }
}
export function createPane(id: string) {
  if (!panes.has(id)) panes.set(id, { selectedId: null, open: emptyThreadState(), draft: {}, generation: 0 })
}
/** Panes hosted inside another (a pinned child-thread tab) focus their host instead (`tabs/open.ts`). */
let paneAlias: (id: string) => string = (id) => id
export function setPaneAlias(alias: (id: string) => string) { paneAlias = alias }
export function focusPane(requested: string) {
  const id = paneAlias(requested)
  if (!panes.has(id) || focusedPaneId === id) return
  focusedPaneId = id
  mirrorFocus(); emit()
}
export function setPane(id: string, patch: Partial<PaneState>) {
  const pane = panes.get(id)
  if (!pane) return
  const next = { ...pane, ...patch }
  const left = pane.selectedId && (pane.selectedId !== next.selectedId || pane.machineId !== next.machineId) ? pane : undefined
  if (left) next.selectedRequestId = undefined
  panes.set(id, next)
  if (patch.open && next.selectedId) {
    const session = sessions.get(paneSessionKey(next))
    if (session) session.open = patch.open
    for (const [otherId, other] of panes) if (otherId !== id && samePaneThread(other, next)) panes.set(otherId, { ...other, open: patch.open })
  }
  mirrorFocus(); emit()
  noteThreadMaybeClosed(left)
}
/** Legacy callers continue addressing the focused pane. */
export function set(patch: Partial<AppState>) {
  state = { ...state, ...patch }
  setPane(focusedPaneId, {
    // A new selection names its machine or means the one the user is at.
    ...(patch.selectedId !== undefined ? { selectedId: patch.selectedId, machineId: patch.selectedMachineId } : {}),
    ...(patch.open !== undefined ? { open: patch.open } : {}),
    ...(patch.draft !== undefined ? { draft: patch.draft } : {}),
  })
}
export function useApp<T>(select: (s: AppState) => T): T {
  const context = useContext(PaneContext)
  return useSyncExternalStore(subscribe, () => select(context?.snapshot ?? (context ? getPaneState(context.id) : state)))
}
export const usePane = useApp
export const getState = () => state

/** One selection per pane for rendering, composer shortcuts and tagged jumps. */
export function selectedApproval({ open, selectedRequestId }: AppState) {
  if (selectedRequestId) {
    const selected = open.pendingApprovals.find(a => a.id === selectedRequestId)
    if (selected) return selected
    if (open.pendingQuestions?.some(q => q.id === selectedRequestId)) return null
  }
  return open.pendingApprovals[0] ?? null
}

/** Observe every state change (navigation history, persistence). */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}


let client: KokoClient | null = null
/**
 * The daemon connection of the machine the user is at, once `connect()` has run. Machine-wide surfaces of this
 * machine (its settings, accounts, spaces, usage) use it. Anything that belongs to a thread or a project asks
 * `threadClient` / `projectClient` for the machine that owns it; `shell/machines.lint.test.ts` keeps the
 * thread-scoped folders honest.
 */
export const getClient = () => client
/**
 * The same connection, named for what it is: surfaces that are about the machine the user is at, not about a thread or
 * a project (its settings, accounts, providers, usage). Thread-scoped folders may use this, never `getClient()`.
 */
export const localClient = getClient
/** The connection for a call that must run now; before the app has connected it throws the `OfflineError` an away machine does, naming the computer. */
export function requireClient(): KokoClient {
  if (client) return client
  const env = activeEnvironment()
  throw new OfflineError('', false, `${env.local ? 'This computer' : env.name} is offline. Try again when it reconnects.`)
}
export { clientFor, clientForProject, clientForThread, useMachineView, useMachines } from './machines/index.ts'
export type { StateThread } from './machines/merged.ts'

// ---- which machine owns what ----

/** The machine that owns a thread, or `undefined` for the one the user is at (the common case, answered without a lookup). */
export function machineOfThreadId(id: ThreadId, hint?: MachineId): MachineId | undefined {
  const hub = machineHub()
  if (hint) return hint === hub.localMachineId ? undefined : hint
  if (hub.machineCount <= 1) return undefined
  const listed = state.threads.find(t => t.id === id)
  if (listed) return listed.machineId
  // A subagent or delegated child is reached from its parent, never listed: `nav.children` knows its machine.
  const child = getNav().children[id] as StateThread | undefined
  if (child) return child.machineId
  // A new remote fork can open before its machine publishes the updated list.
  for (const pane of panes.values()) if (pane.selectedId === id || pane.open.pendingApprovals.some(card => card.thread_id === id)) return pane.machineId
  const owner = hub.machineOfThread(id)
  return owner === hub.localMachineId ? undefined : owner
}
/** The machine that owns a project: the listed project's own machine for one only another machine has, else the local one. */
export function machineOfProjectId(id: string, hint?: MachineId): MachineId | undefined {
  const hub = machineHub()
  if (hint) return hint === hub.localMachineId ? undefined : hint
  if (hub.machineCount <= 1) return undefined
  const owner = hub.set.machineOfProject(id)
  return owner === hub.localMachineId ? undefined : owner
}
/**
 * The client of the machine that owns a thread: the app's own connection for the machine the user is at, the
 * machine set's for another. Throws `OfflineError` while another machine cannot be reached. `null` before the first connect.
 * Pass the thread's `machineId` when the caller has it (ids are unique per machine only).
 */
export function threadClient(id: ThreadId | null | undefined, machineId?: MachineId): KokoClient | null {
  const machine = id ? machineOfThreadId(id, machineId) : machineId ? machineOfThreadId('', machineId) : undefined
  return machine ? machineHub().clientFor(machine) : client
}
/**
 * `threadClient` for a call that must run now. Where `threadClient` hands back `null` (the app has not connected yet) this throws the same
 * `OfflineError` an away machine does, naming the machine, so the failure reads "SatyaMas is offline" instead of "Cannot read properties of null".
 */
export function requireThreadClient(id: ThreadId | null | undefined, machineId?: MachineId): KokoClient {
  const found = threadClient(id, machineId)
  if (found) return found
  const owner = machineId ?? (id ? machineOfThreadId(id) : undefined)
  throw new OfflineError(owner ?? '', false, `${machineNameOf(owner) ?? 'This computer'} is offline. Try again when it reconnects.`)
}
/** `threadClient` for a project (`machineId` picks one of several checkouts). */
export function projectClient(id: string | null | undefined, machineId?: MachineId): KokoClient | null {
  const machine = id ? machineOfProjectId(id, machineId) : machineId ? machineOfProjectId('', machineId) : undefined
  return machine ? machineHub().clientFor(machine) : client
}
/** `projectClient` for a call that must run now: throws the `OfflineError` naming the machine instead of handing back `null`. */
export function requireProjectClient(id: string | null | undefined, machineId?: MachineId): KokoClient {
  const found = projectClient(id, machineId)
  if (found) return found
  const owner = machineId ?? (id ? machineOfProjectId(id) : undefined)
  throw new OfflineError(owner ?? '', false, `${machineNameOf(owner) ?? 'This computer'} is offline. Try again when it reconnects.`)
}
/**
 * `threadClient` for a read that may simply wait: `null` while the thread's machine is away (or before the first connect), never a
 * throw. Use it in render, effects and background reads; with `useThreadLive` in the effect's dependencies the read runs again
 * when the machine is back. A user action keeps `requireThreadClient`, so its error names the machine.
 */
export function threadClientOrNull(id: ThreadId | null | undefined, machineId?: MachineId): KokoClient | null {
  return orNullWhenAway(() => threadClient(id, machineId))
}
/** `projectClient` that hands back `null` while the project's machine is away (see `threadClientOrNull`). */
export function projectClientOrNull(id: string | null | undefined, machineId?: MachineId): KokoClient | null {
  return orNullWhenAway(() => projectClient(id, machineId))
}
/** Whether the machine that owns a thread can be reached now (always for this computer); re-renders when that flips. */
export function useThreadLive(id: ThreadId | null | undefined, machineId?: MachineId): boolean {
  return useMachineLive(id ? machineOfThreadId(id, machineId) : machineId ? machineOfThreadId('', machineId) : undefined)
}
/** `useThreadLive` for a project (`machineId` picks one of several checkouts). */
export function useProjectLive(id: string | null | undefined, machineId?: MachineId): boolean {
  return useMachineLive(id ? machineOfProjectId(id, machineId) : machineId ? machineOfProjectId('', machineId) : undefined)
}
/** One call on the machine that owns a thread. Rejects (never throws) when that machine is offline or the app is not connected. */
export async function callThread<M extends MethodName>(id: ThreadId | null | undefined, method: M, params: ParamsOf<M>, machineId?: MachineId): Promise<ResultOf<M>> {
  return requireThreadClient(id, machineId).call(method, params)
}
/** A thread's own project id on its machine (listed threads of other machines were moved onto the merged project row). */
export const ownProjectId = (thread: { project_id: string; ownProjectId?: string }) => thread.ownProjectId ?? thread.project_id

type Session = { threadId: ThreadId; machineId?: MachineId; open: ThreadState; history: HistoryPrefetch; historyTimer?: ReturnType<typeof setTimeout>; stop?: () => void; ready?: Promise<void>; stream?: OpenStream }
/** Open transcripts, keyed by `(machine, thread)`: ids are unique per machine, not across machines. The machine the user is at is `local`. */
const sessions = new Map<string, Session>()
const LOCAL_KEY = 'local'
const sessionKey = (id: ThreadId, machineId?: MachineId) => scopedKey(machineId ?? LOCAL_KEY, id)
/** The key `transcript/warm.ts` keeps a pane's delayed sync state under. */
export const threadSyncKey = (id: ThreadId, machineId?: MachineId) => sessionKey(id, machineId)
const paneSessionKey = (pane: Pick<PaneState, 'selectedId' | 'machineId'>) => sessionKey(pane.selectedId!, pane.machineId)
const samePaneThread = (a: Pick<PaneState, 'selectedId' | 'machineId'>, b: Pick<PaneState, 'selectedId' | 'machineId'>) => a.selectedId === b.selectedId && a.machineId === b.machineId
/** The session of a thread; by id alone when the caller does not know the machine (it resolves like `threadClient`). */
function sessionOf(id: ThreadId, machineId?: MachineId): Session | undefined {
  return sessions.get(sessionKey(id, machineId ?? machineOfThreadId(id)))
}
const isShown = (key: string) => [...panes.values()].some(p => p.selectedId && paneSessionKey(p) === key)
/** Speculative older pages belong to what is on screen: a hidden session drops them until it is shown again. */
function clearHistory(session: Session, hidden = false) {
  clearTimeout(session.historyTimer)
  session.historyTimer = undefined
  if (hidden) session.history.hide()
  else session.history.clear()
}
/** Prepare one immutable older page after the newest content has painted.
 * No transcript rows are mounted until the reader reaches its existing gate. */
export function primeThreadHistory(id: ThreadId, machineId?: MachineId) {
  if (process.env.KOKO_HISTORY_PREFETCH === '0') return
  const session = historySession(id, machineId), owner = sessionClient(session)
  if (!session?.open.loaded || session.open.nextBeforeSeq == null || session.open.loadingEarlier || !owner) return
  const key = sessionKey(id, session.machineId)
  if (!isShown(key)) return
  session.history.show()
  clearTimeout(session.historyTimer)
  session.historyTimer = setTimeout(() => {
    session.historyTimer = undefined
    if (!isShown(key) || owner !== sessionClient(session) || historySession(id, session.machineId) !== session) return
    session.history.prime(session.open, (cursor, through) => owner.call('threads.get', {
      thread_id: id, include_tool_output: false, defer_tool_stream: true,
      ...EARLIER_HISTORY_PAGE, before_seq: cursor, through_seq: through,
    }))
  }, 250)
}
/** The newest event sequence this window holds for a thread, sent with Stop so the daemon refuses a stop meant for a
 *  round that a clear from another device has since ended (#869). None when the thread is not open here. */
export function seenThrough(id: ThreadId): number | undefined {
  const open = historySession(id, machineOfThreadId(id))?.open
  return open?.loaded ? open.lastSeq : undefined
}
/** A pane without a machine id is explicitly local, even if a remote id matches. */
export const historySession = (id: ThreadId, machineId?: MachineId) => sessions.get(sessionKey(id, machineId))
/** The client a session reads and subscribes through: the app's own for the machine the user is at, else that machine's. */
export function sessionClient(session: Session | undefined): KokoClient | null {
  if (!session) return null
  if (!session.machineId) return client
  try { return machineHub().clientFor(session.machineId) } catch { return null }
}
// ---- sessions kept warm after their pane moves on (#248) ----

/** Session keys, most recently viewed first: which running threads stay subscribed in the background. */
let viewed: string[] = []
function noteViewed(key: string) { viewed = [key, ...viewed.filter(k => k !== key)].slice(0, 64) }
const isRunning = (open: ThreadState) => open.thread?.status === 'running' || open.thread?.status === 'awaiting-approval'
const runningSessions = () => new Set([...sessions].filter(([, s]) => isRunning(s.open)).map(([key]) => key))
let draining = false
function dropSession(key: string) {
  const session = sessions.get(key)
  if (!session) return
  sessions.delete(key); session.stop?.(); disposeSyncing(key)
}
/** A closed thread keeps its session, subscription and cursor for 5 minutes, so reopening it costs nothing. */
const linger = createLinger({
  timers: backgroundTimers,
  expire: key => {
    // The 8 most recently viewed running threads stay subscribed past their linger.
    if (!draining && !isShown(key) && keepsRunningInBackground(key, viewed, runningSessions())) { linger.release(key); return }
    if (!isShown(key)) dropSession(key)
  },
})
/** Whether any pane still shows this thread (the same thread in two panes closes only when the last pane leaves it). */
export const threadShownInPane = (id: ThreadId, machineId?: MachineId) => isShown(sessionKey(id, machineId))
const threadClosedListeners = new Set<(id: ThreadId, machineId?: MachineId) => void>()
/** Observe a thread leaving its last pane without sending (#218): selecting another thread, going home, or closing its pane. */
export function onThreadClosed(listener: (id: ThreadId, machineId?: MachineId) => void): () => void {
  threadClosedListeners.add(listener)
  return () => { threadClosedListeners.delete(listener) }
}
function noteThreadMaybeClosed(before: Pick<PaneState, 'selectedId' | 'machineId'> | undefined) {
  if (!before?.selectedId || threadShownInPane(before.selectedId, before.machineId)) return
  for (const listener of threadClosedListeners) listener(before.selectedId, before.machineId)
}
function releaseUnused() {
  const hidden: string[] = []
  for (const [key, session] of [...sessions]) if (!isShown(key)) {
    clearHistory(session, true)
    // One that never drew the daemon's content (left before it loaded) is not worth keeping.
    if (!session.stream?.fresh) { linger.hold(key); dropSession(key); continue }
    hidden.push(key)
    // No pane shows it and nothing is running: pause the subscription so a reconnect does not
    // read a snapshot for an exited thread ahead of home reconciliation (#434). The session and
    // its cursor stay for the linger; showing it again resumes from that cursor. Running threads
    // keep their background subscription.
    if (!isRunning(session.open)) session.stream?.setPaused(true)
    if (!linger.has(key)) linger.release(key)
  }
  // Too many closed threads: the least recently viewed go first (running ones kept in the background stay).
  for (const key of sessionsToDrop(hidden, viewed, runningSessions())) { linger.hold(key); dropSession(key) }
}
/** Every session, lingering ones included (disconnect, hidden-window compaction). */
function dropAllSessions() {
  draining = true
  try { linger.expireAll() } finally { draining = false }
  for (const key of [...sessions.keys()]) dropSession(key)
}

// ---- the disk cache of opened transcripts ----

/** The cache's machine key: another machine's id, or this environment for the machine the user is at. */
const cacheMachine = (machineId?: MachineId) => machineId ?? `env:${environmentKey()}`
const cache = () => transcriptCache(gpuixConfigDir)
function scheduleCacheWrite(key: string, session: Session) {
  if (!session.open.loaded || !session.open.thread || !session.stream?.fresh) return
  cache().schedule(cacheMachine(session.machineId), session.threadId, () => {
    const open = session.open
    if (!open.loaded || !open.thread || open.thread.status === 'archived') return undefined
    noteCachedSeq(key, open.lastSeq)
    return { lastSeq: open.lastSeq, data: cacheableState(open) }
  })
}
/** Write pending cache records now (the window closing). */
export function flushTranscriptCache() { return cache().flush() }
/** The kept copy of a thread's transcript blocks, for a snapshot while its machine is away.
 *  `complete` is false when the kept copy is only the newest page (`nextBeforeSeq` still
 *  points at older history): a snapshot from it would miss the beginning. */
export async function cachedThreadBlocks(id: ThreadId, machineId?: MachineId) {
  const warm = await cache().load(cacheMachine(machineId), id)
  if (!warm) return null
  return { blocks: warm.data.blocks, complete: warm.data.nextBeforeSeq == null }
}
/** An archived thread: its saved copy is never drawn again, whichever machine owns it. */
export function forgetThreadTranscript(id: ThreadId, machineId?: MachineId) {
  forgetWarm(sessionKey(id, machineId))
  void cache().forget(cacheMachine(machineId), id)
}
/**
 * Closed-client reconciliation for one machine: a fresh subscription is
 * live-only, so a thread archived while this app was closed is never
 * replayed. Read that machine's rows (archived, subagent, and inbound rows
 * included, unbounded) and forget copies they name archived, plus copies
 * absent from a read the daemon marks complete, which is a thread deleted
 * while closed. Absence from any other list removes nothing. A failed read
 * forgets nothing; the next launch or reconnect tries again.
 */
export async function reconcileArchivedTranscripts(owner: KokoClient, machineId?: MachineId): Promise<void> {
  const gone = await reconcileArchivedSavedCopies(cache(), cacheMachine(machineId), () =>
    owner.call('threads.list', { include_archived: true, include_subagents: true, include_inbound: true }))
  for (const id of gone) forgetWarm(sessionKey(id, machineId))
}
/** Local clients whose saved copies were reconciled against archived rows this launch. */
const reconciledLocalClients = new WeakSet<KokoClient>()
/** Forget what is cached for a machine that was removed or forgotten. */
export function wipeMachineTranscripts(machineId: MachineId) {
  forgetWarm(scopedKey(machineId, ''))
  void cache().wipeMachine(cacheMachine(machineId))
}

// ---- first pages fetched ahead of a click (#248) ----

const prefetch = createThreadPrefetch({
  keyOf: (id, machineId) => sessionKey(id, machineId),
  clientFor: (machineId) => {
    if (!machineId) return client
    try { return machineHub().clientFor(machineId) } catch { return null }
  },
  listed: (id, machineId) => state.threads.find(t => t.id === id && t.machineId === machineId),
  hasSession: (key) => sessions.has(key),
})
const PREFETCH_AFTER_LAUNCH_MS = 400
/** Fetch a thread's first page ahead of a click (a hovered sidebar row). */
export function prefetchThread(id: ThreadId, machineId?: MachineId) {
  if (process.env.KOKO_THREAD_PREFETCH !== '0') prefetch.hover(id, machineOfThreadId(id, machineId))
}
/** The rows on screen, top first, waiting for launch to settle (`PREFETCH_AFTER_LAUNCH_MS`). */
let visibleRows: readonly StateThread[] = []
let prefetchSettled = false
/** The sidebar's rows on screen are fetched ahead: at most 6, two at a time, never before launch settled. */
export function prefetchVisible(threads: readonly StateThread[]) {
  visibleRows = threads
  if (prefetchSettled && process.env.KOKO_THREAD_PREFETCH !== '0') prefetch.top(threads.filter(t => t.status !== 'archived'))
}
export function closePaneState(id: string) {
  if (panes.size <= 1 || !panes.has(id)) return
  const left = panes.get(id)
  panes.delete(id); releaseUnused()
  if (focusedPaneId === id) focusedPaneId = panes.keys().next().value!
  mirrorFocus(); emit()
  noteThreadMaybeClosed(left)
}
/** Identity token for asynchronous paging/tool hydration across close/reopen. */
export const getThreadSession = (id: string) => sessionOf(id)
export async function reloadPaneThread(paneId: string, threadId: string) {
  const machineId = panes.get(paneId)?.machineId
  const key = sessionKey(threadId, machineId ?? machineOfThreadId(threadId))
  linger.hold(key); dropSession(key)
  return selectPaneThread(paneId, threadId, false, machineId)
}
/** Characters of text in a transcript, visiting at most `budget` values (the memory log's size estimate). */
function textChars(value: unknown, budget = { left: 200_000 }): number {
  if (typeof value === 'string') return value.length
  if (!value || typeof value !== 'object' || --budget.left < 0) return 0
  let chars = 0
  for (const item of Array.isArray(value) ? value : Object.values(value)) chars += textChars(item, budget)
  return chars
}
addMemoryContext('panes', () => [...panes].map(([id, pane]) => ({
  id, thread: pane.selectedId, loaded: pane.open.loaded, blocks: pane.open.blocks.length,
  moreHistory: pane.open.nextBeforeSeq != null, textKChars: Math.round(textChars(pane.open.blocks) / 1000),
})))
addMemoryContext('sessions', () => sessions.size)
/**
 * Transcript rows held in memory, split by whether a pane still shows them, so a large footprint points at its
 * holder. Totals only. A copy two groups share counts in the first, so later groups are what they alone hold.
 */
export function retainedPayloads() {
  const seen = new Set<Block[]>()
  const hidden = [...sessions].filter(([key]) => !isShown(key)).map(([, session]) => session.open)
  return {
    shown: measurePayloads([...panes.values()].filter(p => p.selectedId).map(p => p.open), seen),
    hiddenRunning: measurePayloads(hidden.filter(isRunning), seen),
    hiddenIdle: measurePayloads(hidden.filter(open => !isRunning(open)), seen),
    prefetched: measurePayloads(prefetchedStates(), seen),
    // Detect stale snapshots even when no subscriber reads the pane again.
    closedPanes: measurePayloads([...paneStateCache].filter(([id]) => !panes.has(id)).map(([, c]) => c.result.open), seen),
  }
}
addMemoryContext('retained', retainedPayloads)
export function getThreadOpen(id: string) { return sessionOf(id)?.open ?? [...panes.values()].find(p => p.selectedId === id)?.open }
/** A deleted Pal cannot take an answer. Its source thread gets no new turn,
 *  so clear the card in open and lingering sessions on the owning machine. */
export function clearDeletedPalQuestions(change: unknown, machineId?: MachineId) {
  const pal = change as { deleted?: boolean; pal_id?: string } | null
  if (!pal?.deleted || !pal.pal_id) return
  for (const session of sessions.values()) {
    const { open, threadId } = session
    if (session.machineId !== machineId || !open.pendingQuestions?.length) continue
    const ids = new Set(open.blocks.flatMap(b => b.kind === 'pal_consultation' && b.palId === pal.pal_id ? [b.consultationId] : []))
    const pendingQuestions = open.pendingQuestions.filter(q => !q.id.startsWith('pal:') || !ids.has(q.id.split(':')[1]!))
    if (pendingQuestions.length !== open.pendingQuestions.length) setSessionOpen(threadId, machineId, { ...open, pendingQuestions })
  }
}

export function setThreadOpen(id: string, open: ThreadState, paced = false, machineId?: MachineId) {
  setSessionOpen(id, machineId ?? machineOfThreadId(id), open, paced)
}
export function setSessionOpen(id: string, owner: MachineId | undefined, open: ThreadState, paced = false) {
  const key = sessionKey(id, owner)
  const session = sessions.get(key)
  if (session) { session.open = open; scheduleCacheWrite(key, session) }
  let shown = false
  let focused = false
  for (const [paneId, pane] of panes) {
    if (pane.selectedId !== id || pane.machineId !== owner) continue
    panes.set(paneId, { ...pane, open })
    shown = true
    if (paneId === focusedPaneId) focused = true
  }
  // A hidden lingering session keeps its state and cache current without waking pages that cannot draw it.
  if (!shown) return
  if (focused) mirrorFocus()
  if (paced && isWindowVisible() && process.env.KOKO_STREAM_EVENT_FRAME !== '0') publication.next()
  else emit()
}

/** Drop a dead client so `connect()` builds a fresh one, re-reading the port and token files. */
let connectionAttempt = 0
export function resetClient() {
  connectionAttempt++
  dropAllSessions()
  listState = undefined
  for (const [id, pane] of panes) panes.set(id, { ...pane, open: emptyThreadState(), generation: pane.generation + 1 })
  mirrorFocus(); emit()
  const previous = client
  if (previous) clearStartupIndex(previous)
  client = null
  machineHub().releasePrimary()
  clearTimeout(retryTimer); refreshing = null; refreshAgain = false; listReadConfirmed = null
  lastActivity = undefined
  previous?.close()
}

/** A cold local start not yet consumed by the first connection: its restored chats may verify against the startup index (#530). */
let coldStartPending = false
let coldStartConsumed = false

export async function connect() {
  if (client) return
  // Before the endpoint (and, from `main.tsx`, before the window): a cold local start begins its login-shell
  // PATH lookup here so it overlaps window setup, and carries the cold hint to the first restore.
  if (!coldStartConsumed && prepareLocalDaemonStartup().cold) coldStartPending = true
  const attempt = ++connectionAttempt
  startupMark('endpoint-start')
  let ep
  try {
    const endpoint = environmentEndpoint()
    ep = endpoint instanceof Promise ? await endpoint : endpoint
    if (attempt !== connectionAttempt) return
    startupMark('endpoint-ready')
  } catch (error) {
    if (attempt !== connectionAttempt) return
    set({ status: 'failed', statusDetail: problemSentence(error, { action: 'connect to kokod' }) })
    return
  }
  // Native sockets authenticate the upgrade with a header and use the trusted
  // app origin, like the mobile client's `createNativeSocket`.
  client = new KokoClient(ep, { createSocket: createGpuixSocket })
  const owner = client
  machineHub().beginPrimary(owner, activeEnvironment())
  client.onStatus((status, detail) => {
    if (owner !== client) return
    set({ status, statusDetail: detail ?? null })
    startupMark('connection', { status })
    if (status === 'open') {
      // Queue the inexpensive navigation index first, then hydrate saved chats
      // concurrently. Git probes refresh after the index is already usable.
      // Only a cold local start registers that index for the restore decision; a warm restore's page fetch
      // and the index stay parallel, so the index never delays it (#530).
      const coldRestore = coldStartPending && activeEnvironment().local
      if (coldRestore) registerStartupIndex(owner, true)
      coldStartPending = false
      coldStartConsumed = true
      void refreshLists()
      reloadOpenTranscripts(coldRestore)
      // Joins the machine set under the daemon's id; a failure there never touches this connection.
      void machineHub().primaryOpened(owner).then(() => watchMachines()).catch(() => {})
      // This machine's daemon may ask this window to install an update (ADE-125); it forgets the window when the
      // connection closes, so it is told again on every reconnect.
      if (activeEnvironment().local) void import('./platform/update.ts').then(({ takeUpdateRequests }) => takeUpdateRequests(owner)).catch(() => {})
    }
  })
  client.onNotification('projects.changed', () => { gitRefreshWanted = true; void refreshLists() })
  client.onNotification('threads.changed', () => void refreshLists())
  client.connect()
}

let refreshing: Promise<void> | null = null
let refreshAgain = false
/**
 * Rows confirmed while a list read is in flight (`listReplay.ts`): their
 * position replays over the read's snapshot instead of being put back, and
 * the change schedules one follow-up read rather than joining this one.
 * Callers note a row before putting it in the list, so the change is judged
 * against the row on screen. Unset when no read is in flight.
 */
let listReadConfirmed: { threads: Map<string, Thread>; archived: Set<string>; projects: Map<string, Project> } | null = null
export function noteConfirmedThread(thread: Thread) {
  if (!listReadConfirmed || isChildThread(thread) || isInboundThread(thread)) return
  if (thread.status === 'archived') return noteConfirmedArchive(thread.id)
  const before = state.threads.find((t) => t.id === thread.id && !t.machineId)
  if (!threadListChanged(before, thread)) return
  listReadConfirmed.threads.set(thread.id, thread)
  listReadConfirmed.archived.delete(thread.id)
  refreshAgain = true
}
export function noteConfirmedArchive(threadId: ThreadId) {
  if (!listReadConfirmed) return
  listReadConfirmed.archived.add(threadId)
  listReadConfirmed.threads.delete(threadId)
  refreshAgain = true
}
export function noteConfirmedProject(project: Project, was?: Project) {
  if (!listReadConfirmed) return
  const before = was ?? state.projects.find((p) => p.id === project.id)
  if (before && before.name === project.name && (before.space_id ?? null) === (project.space_id ?? null)) return
  listReadConfirmed.projects.set(project.id, project)
  refreshAgain = true
}
let retryTimer: ReturnType<typeof setTimeout> | undefined
const activityListeners = new Set<(activity: ThreadActivitySummary[]) => void>()
let lastActivity: { owner: KokoClient; activity: ThreadActivitySummary[] } | undefined
/** Reuse the list read's activity projection instead of issuing another boot RPC. */
export function onThreadActivity(listener: (activity: ThreadActivitySummary[]) => void) {
  activityListeners.add(listener)
  if (lastActivity?.owner === client) listener(lastActivity.activity)
  return () => { activityListeners.delete(listener) }
}

/**
 * Reload the project and thread lists. Calls that arrive while one is in flight
 * (a burst of `threads.changed` from busy agents) fold into a single rerun, so a
 * slow daemon gets at most one list request at a time. A failed first load
 * retries after 3 s instead of leaving the window on "Connecting".
 */
export function refreshLists(): Promise<void> {
  if (refreshing) {
    refreshAgain = true
    return refreshing
  }
  const owner = client
  refreshing = (async () => {
    try {
      do {
        refreshAgain = false
        await loadLists()
      } while (refreshAgain && owner === client)
    } catch {
      if (owner !== client) return
      clearTimeout(retryTimer)
      if (!state.listsLoaded && client?.status === 'open') retryTimer = setTimeout(() => void refreshLists(), 3000)
    } finally {
      if (owner !== client) return
      listReadConfirmed = null
      refreshing = null
      // A request that arrived while a failing load was in flight (say, from a
      // reconnect) still runs once the connection is open.
      if (refreshAgain && client?.status === 'open') {
        refreshAgain = false
        void refreshLists()
      }
    }
  })()
  return refreshing
}

/** The daemon's last thread list; new chats it does not list yet are shown with it (`composer/newChats.ts`). */
let listedThreads: Thread[] = []
/** Every optimistic thread object put in the list, so a merge can take them out again without touching the daemon's. */
const optimisticThreads = new WeakSet<Thread>()
/** The list with the new chats merged in. Without `base` it is the current list (live events and local changes included),
 *  never the last `loadLists()` snapshot, which would bring back archived threads and old statuses and titles. */
function withNewChats(base: readonly Thread[] = state.threads): Thread[] {
  const { threads, listed } = mergeIntoCurrent(base, newChats.unlisted(), optimisticThreads)
  if (listed.length) queueMicrotask(() => newChats.listed(listed))
  return threads
}
// A new chat appears in the list (and its page) on the frame it starts, follows its create's state while the daemon has no
// row for it, and loads its transcript once the daemon made it. The server copy keeps the id, so no row remounts.
newChats.subscribe(() => {
  set({ threads: withNewChats() })
  for (const [paneId, pane] of panes) {
    const id = pane.selectedId
    const chat = newChats.get(id)
    if (!id || sessions.has(sessionKey(id)) || chat?.adoptedId) continue
    // Created, or listed by the daemon after a create that failed here (a dropped reply): the daemon's thread loads.
    const loads = chat ? chat.state === 'created' : !!pane.open.thread && optimisticThreads.has(pane.open.thread)
    if (loads) void selectPaneThread(paneId, id, true, chat?.machineId).catch(error => console.error('[pane] Unable to load thread:', error))
    else if (chat && pane.open.thread?.status !== chat.thread.status) setPane(paneId, { open: { ...pane.open, thread: chat.thread } })
  }
})

// ---- the merged lists (design §5.2 step 2) ----

const merger = new ListMerger()
/** Project ids that only another machine has: listed after the local projects. */
let foreignIds = new Set<string>()
/** Machines that have a checkout of a listed project, for the project row's tooltip. */
let machinesOf = new Map<string, MachineId[]>()
/** The machines that have a checkout of a listed project (empty with one machine). */
export const machinesOfProject = (projectId: string): readonly MachineId[] => machinesOf.get(projectId) ?? []
/** Copies of listed projects whose folder is gone on their machine (empty with one machine). */
let goneOf = new Map<string, GoneCopy[]>()
const NO_GONE: readonly GoneCopy[] = []
export const goneCopiesOf = (projectId: string): readonly GoneCopy[] => goneOf.get(projectId) ?? NO_GONE
/** The space another machine's projects are listed in; `spaces/` registers it (the default space). */
let foreignSpace: () => string | null = () => null
export function setForeignSpace(resolve: () => string | null) { foreignSpace = resolve }

const sameProjects = (current: readonly Project[], local: readonly Project[]) =>
  current === local || (foreignIds.size > 0 && current.length >= local.length && local.every((p, i) => current[i] === p))

/** The local lists plus what the other machines list. With one machine this is the local lists, untouched. */
function composeLists(localProjects: readonly Project[], localThreads: readonly StateThread[]): { projects: Project[]; threads: StateThread[] } {
  const composed = composeListsOnly(localProjects, localThreads)
  applyRemoteChildren(composed.children)
  return composed
}

/** Children another machine's threads started on this one: listed by its daemon, reached from the thread that started them. */
const originChildren = new OriginChildren()
/**
 * `live.ts` hands over every event of a child another machine started here. With several machines it is nested under the
 * thread that started it (`composeLists`) and this returns true; with one, `live.ts` keeps it as it always did.
 */
export function noteOriginChild(thread: Thread): boolean {
  const several = machineHub().machineCount > 1
  if (originChildren.put(thread) && several) remoteChanged()
  return several
}
export function forgetOriginChild(id: ThreadId) {
  if (originChildren.remove(id) && machineHub().machineCount > 1) remoteChanged()
}

/** Delegated children other machines run for threads listed here; they go to `nav.children`, not the thread list. */
let remoteChildIds: ReadonlySet<string> = new Set()
function applyRemoteChildren(children: readonly StateThread[]) {
  const next = withRemoteChildren(getNav().children, children, remoteChildIds)
  remoteChildIds = next.ids
  if (next.children) setNav({ children: next.children })
}

function composeListsOnly(localProjects: readonly Project[], localThreads: readonly StateThread[]): { projects: Project[]; threads: StateThread[]; children: StateThread[] } {
  const hub = machineHub()
  // Until the daemon answered and the machine is known, nothing can be told apart from another machine's: the local lists stand alone.
  if (hub.machineCount <= 1 || !hub.localMachineId) {
    if (foreignIds.size) { foreignIds = new Set(); machinesOf = new Map(); goneOf = new Map() }
    return { projects: localProjects as Project[], threads: localThreads as StateThread[], children: [] }
  }
  hub.ingestPrimaryNow()
  const merged = merger.merge({ view: hub.view(), localProjects, spaceOfForeign: foreignSpace, children: remoteChildStore.get() })
  foreignIds = new Set(merged.projects.slice(localProjects.length).map(p => p.id))
  machinesOf = merged.machinesOf
  goneOf = merged.goneOf
  const threads = merged.threads.length ? [...localThreads, ...merged.threads].sort(byPinnedThenNewest) : localThreads as StateThread[]
  const children = originChildren.list.length ? [...merged.children, ...originChildren.list] : merged.children
  const nested = underParents(children, threads, hub.localMachineId!)
  // What this machine's daemon records of its threads' children on other machines decides over a stale copy (ADE-121).
  const records = remoteDelegationStore.list()
  const recorded = records.length ? recordOverlay.apply(nested, records, new Map(localThreads.map(th => [th.id, th]))) : nested
  return { projects: merged.projects, threads, children: recorded }
}
const recordOverlay = new RemoteRecordOverlay()

let viewStop: (() => void) | undefined
let machinesStop: (() => void) | undefined
let remoteDirty = false
/** Another machine's lists or status changed: list them again (in a microtask, once per burst). */
function remoteChanged() {
  if (remoteDirty) return
  remoteDirty = true
  queueMicrotask(() => { remoteDirty = false; refreshMerged() })
}
function refreshMerged() {
  if (!state.listsLoaded) return
  const local = state.threads.filter(th => !th.machineId)
  const composed = composeLists(state.projects.filter(p => !foreignIds.has(p.id)), local)
  // New chats for another machine are in neither list yet; they stay until that machine lists them.
  const threads = withNewChats(composed.threads)
  if (composed.projects.length !== state.projects.length || composed.projects.some((p, i) => p !== state.projects[i]) || threads.length !== state.threads.length || threads.some((th, i) => th !== state.threads[i])) {
    set({ projects: composed.projects, threads })
  }
  // A pane restored on a thread another machine owns could not open until that machine's lists arrived.
  for (const [paneId, pane] of panes) if (pane.selectedId && !pane.open.loaded && !sessions.has(paneSessionKey(pane))) {
    const owner = machineOfThreadId(pane.selectedId)
    if (owner && owner !== pane.machineId) void selectPaneThread(paneId, pane.selectedId, false, owner).catch(error => console.error('[pane] Unable to load thread:', error))
  }
}
/** Machines the set listed; one that leaves it (removed, forgotten, re-keyed) takes its cached transcripts along. */
let knownMachines = new Set<string>()
function forgetRemovedMachines(ids: readonly string[]) {
  const now = new Set(ids)
  for (const id of knownMachines) if (!now.has(id)) wipeMachineTranscripts(id)
  knownMachines = now
}
/** Follow the machine set: with more than one machine the merged view is kept up to date, with one nothing is read. */
function watchMachines() {
  const hub = machineHub()
  const sync = () => {
    forgetRemovedMachines(hub.connections().map(c => c.record.machineId))
    const several = hub.machineCount > 1
    if (several && !viewStop) viewStop = hub.subscribe(remoteChanged)
    if (!several && viewStop) { viewStop(); viewStop = undefined }
    remoteChanged()
  }
  if (!machinesStop) {
    const stops = [hub.onMachinesChanged(sync), remoteChildStore.subscribe(remoteChanged), remoteDelegationStore.subscribe(remoteChanged)]
    machinesStop = () => { for (const stop of stops) stop() }
  }
  sync()
}
/** A machine that cannot be reached is a notice, not an error screen. */
function notifyOffline(error: unknown) {
  console.warn('[machines] offline:', error)
  void import('./shell/toasts.tsx').then(({ toast }) => toast.info('That machine is offline. Its threads show from the last time it was online.')).catch(() => {})
}

/** A `projects.changed` asked for the projects' Git state to be read again on the next list refresh. */
let gitRefreshWanted = false
const takeGitRefresh = () => { const wanted = gitRefreshWanted; gitRefreshWanted = false; return wanted }
/** The thread list as the daemon's cursor sees it (`threadListCursor.ts`); unset until the first read of a connection. */
let listState: ThreadListState | undefined
let listOwner: KokoClient | undefined

async function loadLists() {
  if (!client) return
  const owner = client
  const confirmed = { threads: new Map<string, Thread>(), archived: new Set<string>(), projects: new Map<string, Project>() }
  listReadConfirmed = confirmed
  const initial = !state.listsLoaded
  const previous = listOwner === owner ? listState : undefined
  // The first read of a connection is bounded (active and pinned threads plus the newest 25 settled per project);
  // later reads ask only for rows changed since the cursor. Daemons without cursors answer the full list either way.
  const request = previous ? refreshParams(previous) : { settled_limit: FIRST_LIST_SETTLED_LIMIT }
  startupMark('lists-start', { since: request.since_seq ?? null })
  const [p, t] = await Promise.all([
    // Git probes (one subprocess per project, ~0.6 s for 20 projects on Windows) run when projects changed and once
    // after launch, not on every thread change: with a list cursor the thread side of a refresh costs milliseconds.
    owner.call('projects.list', initial || !(takeGitRefresh() || !hasListCursor(previous)) ? { refresh_git: false } : {}),
    owner.call('threads.list', request).then(result => {
      settleStartupIndex(owner, { capable: result.head_seq !== undefined, threads: result.threads })
      if (owner !== client) return result
      learnCapable(owner, result.head_seq !== undefined)
      listState = applyThreadList(listOwner === owner ? listState : undefined, request, result)
      listOwner = owner
      const archivedCounts = Object.fromEntries((result.archived ?? []).map(({ project_id, count }) => [project_id, count]))
      if (JSON.stringify(archivedCounts) !== JSON.stringify(state.archivedCounts)) set({ archivedCounts })
      lastActivity = { owner, activity: listState.activity }
      for (const listener of activityListeners) listener(lastActivity.activity)
      return { ...result, threads: listState.threads, activity: listState.activity }
    }),
  ]).catch(error => { settleStartupIndex(owner, null); throw error })
  if (owner !== client) return
  startupMark('lists-ready', { projects: p.projects.length, threads: t.threads.length })
  listedThreads = replayThreadPositions(
    t.threads.filter((th) => !isChildThread(th) && !isInboundThread(th) && th.status !== 'archived'),
    confirmed.threads.values(),
    confirmed.archived,
  ).sort(byPinnedThenNewest)
  const projects = replayProjectPositions(p.projects, confirmed.projects.values())
  originChildren.replace(t.threads)
  // The set learns this machine's lists first, so a project the user has here is not listed again for another machine's checkout.
  machineHub().ingestPrimary(owner, projects, replayThreadPositions(t.threads, confirmed.threads.values(), confirmed.archived), t.activity)
  const composed = composeLists(projects, listedThreads)
  const omitted = listState?.omitted ?? {}
  set({ projects: composed.projects, threads: withNewChats(composed.threads), listsLoaded: true, ...(JSON.stringify(omitted) !== JSON.stringify(state.omitted) ? { omitted } : {}) })
  // Once per local connection, in the background: copies of threads archived
  // while the app was closed leave now, not when someone opens them.
  if (!reconciledLocalClients.has(owner)) {
    reconciledLocalClients.add(owner)
    void reconcileArchivedTranscripts(owner).catch(() => reconciledLocalClients.delete(owner))
  }
  // At launch the restored threads and the sidebar go first; the rows on screen are fetched ahead once they had their turn.
  if (initial && !prefetchSettled) backgroundTimers.setTimeout(() => { prefetchSettled = true; if (owner === client) prefetchVisible(visibleRows) }, PREFETCH_AFTER_LAUNCH_MS)
  if (initial) {
    // Preserve the usual Git self-heal without putting one subprocess per
    // project on the first sidebar paint's critical path. Notifications may
    // arrive while this runs; a fresh explicit list read remains authoritative.
    void owner.call('projects.list', {}).then(result => {
      if (owner !== client || !sameProjects(state.projects, projects)) return
      const changed = result.projects.length !== p.projects.length || result.projects.some((project, index) => {
        const before = p.projects[index]!
        return project.id !== before.id || project.updated_at !== before.updated_at || project.is_git !== before.is_git
      })
      if (changed) { const fresh = replayProjectPositions(result.projects, confirmed.projects.values()); machineHub().ingestPrimary(owner, fresh, t.threads, t.activity); set({ projects: composeLists(fresh, state.threads.filter(th => !th.machineId)).projects }) }
    }, () => {})
  }
  for (const [paneId, pane] of panes) if (pane.selectedId && !pane.open.loaded && !sessions.has(paneSessionKey(pane))) void selectPaneThread(paneId, pane.selectedId, false, pane.machineId).catch(error => console.error('[pane] Unable to load thread:', error))
  const want = process.env.KOKO_GPUIX_THREAD
  if (want && !state.selectedId) {
    const match = listedThreads.find((th) => th.id === want || th.title.toLowerCase().includes(want.toLowerCase()))
    if (match) void selectThread(match.id)
  }
}

/** "Show more" on a project the bounded list cut: its next older settled threads. */
export async function loadMoreThreads(projectId: string) {
  const owner = client
  if (!owner || listOwner !== owner || !listState || !(listState.omitted[projectId] > 0)) return
  const request = moreParams(listState, projectId)
  const result = await owner.call('threads.list', request)
  if (owner !== client || listOwner !== owner || !listState) return
  listState = applyThreadList(listState, request, result)
  await refreshLists()
}
/**
 * Activity changed (runtime tasks, children): with a list cursor this is a `threads.list {since_seq}` read merged into
 * the list, which also notifies `onThreadActivity`. Returns false when the daemon has no cursor (the caller re-reads).
 */
export async function refreshListActivity(): Promise<boolean> {
  if (!client || listOwner !== client || !hasListCursor(listState)) return false
  await refreshLists()
  return true
}

const openEventListeners = new Set<(event: ThreadEvent) => void>()
/** Observe the open thread's live events after they are folded in (earlier-history replay). */
export function onOpenEvent(listener: (event: ThreadEvent) => void): () => void {
  openEventListeners.add(listener)
  return () => openEventListeners.delete(listener)
}

export function selectThread(id: ThreadId | null, machineId?: MachineId) { return selectPaneThread(focusedPaneId, id, false, machineId) }
/** `machineId` names the owner of a thread another machine listed; without it the owner is looked up (`machineOfThreadId`). */
export async function selectPaneThread(paneId: string, id: ThreadId | null, keepOpen = false, machineId?: MachineId, startupRestore = false) {
  const pane = panes.get(paneId)
  if (!pane) return
  // Leaving a thread whose editor draft failed to save (or conflicted) blocks until it is saved or
  // discarded (#296); the dialog re-runs this switch. Same-thread refresh and rehydration never block.
  if (id !== pane.selectedId && threadLeaveBlocked(pane.selectedId, () => {
    if (panes.get(paneId)?.selectedId === pane.selectedId) void selectPaneThread(paneId, id, keepOpen, machineId, startupRestore)
  })) return
  const generation = pane.generation + 1
  const machine = id ? machineOfThreadId(id, machineId) : undefined
  const key = id ? sessionKey(id, machine) : ''
  // A repeat explicit selection refreshes a sole owner, retaining race protection; a refresh reads the daemon, not the cache.
  // A pane restored on a thread at launch is not a refresh: only an open session is.
  const refresh = !!id && sessions.has(key) && pane.selectedId === id && pane.machineId === machine && ![...panes].some(([other, p]) => other !== paneId && p.selectedId === id && p.machineId === machine)
  if (refresh) { linger.hold(key); dropSession(key) }
  const existing = id ? sessions.get(key) : undefined
  // A lingering session (closed less than 5 minutes ago, or running in the background) is current: it shows at once.
  if (existing) { linger.hold(key); noteViewed(key); existing.stream?.setPaused(false) }
  if (id) traceThreadClick(id, 'select')
  // A new chat the daemon has not made yet opens on its own record: its first message shows as a pending bubble, and the
  // transcript loads when the create answers (`newChats.subscribe` above).
  const uncreated = id && !existing && newChats.uncreated(id) ? newChats.get(id)!.thread : null
  if (uncreated) {
    // A chat started for another machine opens on that machine's id (its composer and sends resolve the owner from it).
    setPane(paneId, { selectedId: id, machineId: newChats.get(id)!.machineId, open: { ...emptyThreadState(), thread: uncreated, loaded: true }, generation })
    releaseUnused()
    return
  }
  setPane(paneId, { selectedId: id, machineId: machine, open: existing?.open ?? (keepOpen ? pane.open : emptyThreadState()), generation })
  if (id) traceThreadContent(id, panes.get(paneId)!.open, existing ? 'session' : 'pane', afterFrame)
  releaseUnused()
  if (!id || !client) return
  if (existing) { await existing.ready; primeThreadHistory(id, machine); return }
  // Another machine that is not connected is dialed now and the open waits for it (ADE-124); its cached copy shows
  // meanwhile, and stays (with a notice) when it cannot be reached.
  const cached = () => state.threads.find(t => t.id === id && t.machineId === machine)
  const stillOpen = () => { const now = panes.get(paneId); return !!now && now.generation === generation && now.selectedId === id && now.machineId === machine }
  const pending = openOwner(machine, client, {
    clientFor: (target) => machineHub().clientFor(target),
    reach: (target) => machineHub().reachMachine(target),
    wanted: stillOpen,
    waiting: () => { const thread = cached(); if (thread) setPane(paneId, { open: { ...emptyThreadState(), thread } }) },
  })
  // Synchronous unless the machine must connect first, so an ordinary open keeps its timing.
  const opened = pending instanceof Promise ? await pending : pending
  if (opened.kind === 'gone') return
  if (opened.kind === 'offline') {
    const thread = cached()
    if (thread) setPane(paneId, { open: { ...emptyThreadState(), thread, loaded: true } })
    notifyOffline(opened.error)
    return
  }
  const owner = opened.owner
  // Another selection may have opened this thread while it waited.
  if (pending instanceof Promise && sessions.has(key)) { await sessions.get(key)!.ready; return }
  const session: Session = { threadId: id, ...(machine ? { machineId: machine } : {}), open: emptyThreadState(), history: new HistoryPrefetch() }
  session.stop = () => clearHistory(session)
  sessions.set(key, session)
  noteViewed(key)
  const valid = () => (machine ? true : owner === client) && sessions.get(key) === session
  session.ready = (async () => {
    startupMark('thread-start', { id })
    // A first page fetched ahead of the click, else the disk copy: either is drawn before any round trip.
    const prefetched = refresh ? undefined : takePrefetched(key)
    const warm = prefetched ?? (refresh ? undefined : await cache().load(cacheMachine(machine), id))
    const diskSeq = !prefetched && warm ? warm.lastSeq : undefined
    // A cold restore verifies its disk copy against the in-flight index; a prefetched page, a warm restore,
    // a manual selection and another machine's chat all open at once (#530).
    const startupIndex = startupRestore && !prefetched && !machine ? startupIndexFor(owner) : undefined
    if (!valid()) return
    if (warm) noteCachedSeq(key, warm.lastSeq)
    else startSyncing(key)
    let refreshed = false
    const stream = openThreadStream(owner, { threadId: id, ...(warm ? { cached: warm } : {}), capable: isCapable(owner), ...(startupIndex ? { startupIndex: { index: startupIndex } } : {}) }, {
      get: () => session.open,
      learned: value => learnCapable(owner, value),
      set: (next, source, event) => {
        if (!valid()) return
        if (source === 'event') {
          // A snapshot from before this event cannot repair newly exposed older
          // rows. Demand loading keeps its existing in-flight event replay.
          applyThreadEvent(id, machine, next, event!)
          return
        }
        if (source !== 'cache') { session.history.clear(); stopSyncing(key) }
        if (source === 'daemon' || source === 'snapshot') refreshed = true
        setSessionOpen(id, machine, next)
        traceThreadContent(id, next, source, afterFrame)
        if (source !== 'cache') {
          startupMark('thread-ready', { id, from: source, blocks: next.blocks.length })
          memoryStep('thread-open', { id, from: source, blocks: next.blocks.length })
        }
      },
    })
    session.stream = stream
    session.stop = () => { clearHistory(session); stream.stop() }
    if (!valid()) { stream.stop(); return }
    try { await stream.ready } finally { stopSyncing(key) }
    if (!valid()) return
    // A warm disk copy that matched the daemon cursor is already on disk: no write needed.
    if (diskSeq === undefined || refreshed || session.open.lastSeq !== diskSeq) scheduleCacheWrite(key, session)
    primeThreadHistory(id, machine)
  })()
  try { await session.ready } catch (error) {
    if (valid()) { dropSession(key); throw error }
  }
}
/**
 * Hidden-window compaction (`platform/surface.ts`, the desktop's
 * `releaseCachedData`): drop every open transcript's blocks and its live
 * subscription. The thread record, selection and pending requests stay, so the
 * composer and its drafts are untouched.
 */
export function releaseOpenTranscripts() {
  void flushTranscriptCache()
  dropAllSessions()
  for (const [id, pane] of panes) panes.set(id, { ...pane, open: compactThreadState(pane.open), generation: pane.generation + 1 })
  mirrorFocus(); emit()
}
/** Showing the window again rehydrates each pane's thread (the desktop's `loadOpenThreads`). */
export function reloadOpenTranscripts(startupRestore = false) {
  for (const [id, pane] of panes) if (pane.selectedId && !pane.open.loaded) void selectPaneThread(id, pane.selectedId, true, pane.machineId, startupRestore).catch(error => console.error('[pane] Unable to reload thread:', error))
}
const threadEventListeners = new Set<(id: string, event: ThreadEvent, machineId?: MachineId) => void>()
export function onThreadEvent(listener: (id: string, event: ThreadEvent, machineId?: MachineId) => void) {
  threadEventListeners.add(listener)
  return () => { threadEventListeners.delete(listener) }
}
/** Fold one live event into its session, publish the state and notify observers in event order. */
export function applyThreadEvent(id: ThreadId, owner: MachineId | undefined, next: ThreadState, event: ThreadEvent) {
  historySession(id, owner)?.history.clear()
  // Text, thinking and tool-output deltas arrive in bursts; join only their UI publication at the next display frame.
  const paced = event.kind === 'assistant_text_delta' || event.kind === 'assistant_thinking_delta' || event.kind === 'tool_call_output_delta'
  setSessionOpen(id, owner, next, paced)
  for (const listener of threadEventListeners) listener(id, event, owner)
  if (state.selectedId === id && state.selectedMachineId === owner) for (const listener of openEventListeners) listener(event)
}

export async function send(text: string) { return sendFromPane(focusedPaneId, text) }
export async function sendFromPane(paneId: string, text: string) {
  const state = getPaneState(paneId)
  const generation = getPane(paneId)?.generation
  const body = text.trim()
  if (!body || !client) return
  const message = { parts: [{ type: 'text' as const, text: body }] }
  if (state.selectedId) {
    await (threadClient(state.selectedId, state.selectedMachineId) ?? client).call('threads.send', { thread_id: state.selectedId, message })
    return
  }
  // Home: start a thread in the draft's project, or a free chat (desktop `createThread`).
  const recent = state.threads[0]
  const owner = client
  const created = await owner.call('threads.create', {
    ...(state.draft.projectId ? { project_id: state.draft.projectId } : {}),
    provider: recent?.provider ?? { kind: 'claude-code', instance: 'default' },
    message,
  })
  if (owner !== client) return
  await refreshLists()
  if (owner === client && getPane(paneId)?.generation === generation) void selectPaneThread(paneId, created.id)
}

/** Show the home screen for a project's new thread (or a free chat without one). */
export function selectDraft(projectId?: string, purpose?: 'thread' | 'coordinator'): Promise<void> {
  set({ draft: { ...(projectId ? { projectId } : {}), ...(purpose ? { purpose } : {}) } })
  return selectThread(null)
}

export function toggleProject(id: string) {
  set({ collapsed: { ...state.collapsed, [id]: !state.collapsed[id] } })
}

export function toggleSidebar() {
  set({ sidebarOpen: !state.sidebarOpen })
}
