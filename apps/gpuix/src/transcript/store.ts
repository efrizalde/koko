import { activeEnvironment } from '../shell/environment.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { toastProblem } from '../problems/toast.ts'
import { problemSentence } from '../problems/sentence.ts'
import { actionPhrase } from '../problems/action.ts'
import { DeferredReads } from '../shell/deferredReads.ts'
import { onFrame } from '../native/frame.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { ToolOutputHydrator } from './hydrateToolOutput.ts'
import { startupMark } from '../perf/startup.ts'
import { addMemoryContext, memoryStep } from '../perf/memoryLog.ts'
import { createStreamTopology } from './streamBlocks.ts'
import { BoundedRetention, estimateRetainedBytes, type RetentionStats } from './storeRetention.ts'
import { pendingFor, removePending, settledPending, subscribePending, withPending } from '../composer/pending.ts'
// Transcript-side state and actions, mirroring `apps/desktop/src/state/rpc.ts`
// for the parts the transcript owns: approvals, saved tool output, turn diffs,
// earlier history pages, and per-row disclosure state that must survive a row
// being unmounted by the virtual list.
import { useCallback, useContext, useMemo, useEffect, useState, useSyncExternalStore } from 'react'
import { TranscriptRowStateScope } from './rowStateScope.ts'
import { prependThreadHistory, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { EARLIER_HISTORY_PAGE, historyPageShowedNothing, historyTop } from '../../../../packages/koko-client/src/historyPaging.ts'
import type { ApprovalDecision, Diff, ForkEnvironment, Thread, ThreadEvent, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { useNav } from '../nav/store.ts'
import { machineOfThreadId, seenThrough, threadClient, getPaneIds, getThreadSession, primeThreadHistory, historySession, sessionClient, setSessionOpen, threadSyncKey, reloadPaneThread, getThreadOpen, setThreadOpen, getFocusedPaneId, getPane, getPaneState, onThreadEvent, subscribe, useApp, usePaneAccess, usePaneId } from '../state.ts'
import { readClipboardText as readSystemClipboardText, writeClipboardText } from '../platform/os.ts'
import { attemptCopy } from './copyText.ts'

export type ToolBlock = Extract<Block, { kind: 'tool' }>

/** Daemon errors as one readable line (`errorText` in the desktop). */
export function errorText(error: unknown): string {
  return errorMessage(error)
}

function rpc(threadId?: ThreadId) {
  const client = threadClient(threadId)
  if (!client) throw new Error('Not connected')
  return client
}
/** The client a stale guard compares: the owner of `threadId`, or null while that machine cannot be reached. */
function liveClient(threadId: ThreadId) {
  try { return threadClient(threadId) } catch { return null }
}
/** The thread an approval belongs to, read from the panes that show it (the machine it must be answered on). */
function approvalThread(id: string): ThreadId | undefined {
  for (const paneId of getPaneIds()) { const found = getPaneState(paneId).open.pendingApprovals.find(a => a.id === id); if (found) return found.thread_id }
}

// ---- row state (`useTranscriptRowState`) ----

const rowState = new Map<string, unknown>()
/** Perf harnesses only (`perf/tree`): the starting value of a row nobody has toggled yet; undefined keeps the row's own. */
let rowDefault: ((key: string) => unknown) | null = null
export function setRowStateDefault(value: ((key: string) => unknown) | null) {
  rowDefault = value
}

/** Read saved disclosure state for a row without requiring the row to mount. */
export function readRowState<T>(paneId: string, scope: Map<string, unknown> | null, name: string, initial: T): T {
  const key = `${paneId}:${name}`
  if (scope?.has(key)) return scope.get(key) as T
  if (rowState.has(key)) return rowState.get(key) as T
  return (rowDefault?.(key) as T | undefined) ?? initial
}

/** Persist disclosure state across virtual-list unmounts and remounts. */
export function writeRowState<T>(paneId: string, scope: Map<string, unknown> | null, name: string, next: T): void {
  const key = `${paneId}:${name}`
  scope?.set(key, next)
  rowState.delete(key)
  rowState.set(key, next)
  if (rowState.size > 2000) rowState.delete(rowState.keys().next().value!)
}

/** Read saved disclosures without mounting each row, for initial height estimates. */
export function useSavedDisclosure() {
  const pane = usePaneId()
  const scope = useContext(TranscriptRowStateScope)
  return (name: string) => !!readRowState(pane, scope, name, false)
}

/** Disclosure state keyed by row identity: a row scrolled out of the virtual
 *  list and back keeps whether it was open. */
export function useRowState<T>(key: string, initial: T): [T, (value: T) => void] {
  const pane = usePaneId()
  const scope = useContext(TranscriptRowStateScope)
  const [value, setValue] = useState<T>(() => readRowState(pane, scope, key, initial))
  const set = useCallback((next: T) => {
    writeRowState(pane, scope, key, next)
    setValue(next)
  }, [pane, scope, key])
  return [value, set]
}

/** Forget row state when another thread opens, so ids never leak across threads. */
export function resetRowState() {
  rowState.clear()
  diffs.clear()
  patches.clear()
  threadDiffVersions.clear()
  patchLoads.clear()
  childThreads.clear()
  earlierErrors.clear()
  pinnedDiffs.clear()
  pinnedChildThreads.clear()
  diffLoads.clear()
  childLoads.clear()
}

// ---- tiny external stores ----

function createCell<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return
      value = next
      for (const l of listeners) l()
    },
    subscribe(l: () => void) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    get subscriberCount() { return listeners.size },
  }
}

// ---- bounded cache helpers ----

/** Threads selected in any pane; caches keep their entries ahead of inactive ones. */
function shownThreadIds(): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const paneId of getPaneIds()) {
    const id = getPaneState(paneId).selectedId
    if (id) ids.add(id)
  }
  return ids
}

function shownThreadSyncKeys(): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const paneId of getPaneIds()) {
    const pane = getPaneState(paneId)
    if (pane.selectedId) keys.add(threadSyncKey(pane.selectedId, pane.selectedMachineId))
  }
  return keys
}

/** Cache namespace for a thread on the machine `rpc` addresses: thread ids are unique per machine only. */
function threadScope(threadId: ThreadId): string {
  return threadSyncKey(threadId, machineOfThreadId(threadId))
}

function pin(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function unpin(map: Map<string, number>, key: string) {
  const count = map.get(key)
  if (count === undefined) return
  if (count === 1) map.delete(key)
  else map.set(key, count - 1)
}

// ---- clipboard ----

/** Copy text, surfacing a failed write as a problem toast. Resolves true only when the text landed, so a caller may show its "Copied" label then and not before. */
export function copyText(text: string): Promise<boolean> {
  return attemptCopy(writeClipboardText, text, (error) => toastProblem(error, { action: 'copy the text' }))
}

/** The clipboard's text (a pasted sign-in code). Empty when it holds none or cannot be read. */
export function readClipboardText(): Promise<string> {
  return readSystemClipboardText().catch(() => '')
}

// ---- approvals and questions ----

export async function respondApproval(id: string, decision: ApprovalDecision) {
  await rpc(approvalThread(id)).call('approvals.respond', { approval_id: id, ...decision })
}

export async function interrupt(threadId: ThreadId) {
  await rpc(threadId).call('threads.interrupt', { thread_id: threadId, seen_through: seenThrough(threadId) })
}

export async function answerQuestions(threadId: ThreadId, requestId: string, answers: string[]) {
  await rpc(threadId).call('threads.answer', { thread_id: threadId, request_id: requestId, answers })
}

/**
 * Surface a failure from an action that has no inline place to show it: a toast with the plain headline, one sentence and Copy
 * (`toastProblem`). `action` is what was being done, in the old title form too ("Unable to open link" reads as "open link").
 */
export function reportError(action: string, error: unknown) {
  toastProblem(error, { action: actionPhrase(action) })
}

// ---- saved tool output (`hydrateToolOutput`) ----

const toolOutput = new ToolOutputHydrator({
  open: getThreadOpen,
  session: getThreadSession,
  environment: activeEnvironment,
  setOpen: (threadId, open) => setThreadOpen(threadId, open),
  fetch: (threadId, block, throughSeq, includeStream) => rpc(threadId).call('threads.tool_output', {
    thread_id: threadId,
    tool_call_id: block.call.id,
    start_seq: block.seq,
    through_seq: throughSeq,
    include_tool_stream: includeStream,
  }),
  report: error => reportError('Unable to load tool result', error),
  scheduleFrame: run => {
    // Hidden windows receive no display frames; flush their completed reads
    // right away instead of leaving the batch parked until the window returns.
    let cancelled = false
    let cancel: (() => void) | undefined
    const fire = () => {
      if (cancelled) return
      cancelled = true
      cancel?.()
      run()
    }
    if (!isWindowVisible()) { queueMicrotask(fire); return () => { cancelled = true } }
    const stopFrame = onFrame(fire)
    const stopVisibility = onWindowVisibility(fire)
    cancel = () => { stopFrame(); stopVisibility() }
    if (cancelled) cancel()
    return () => { cancelled = true; cancel?.() }
  },
})

/** Fetch an omitted result or stream once and fold it into the open transcript. `quiet` reads (a delegation row
 * naming its child) report no error and are not retried when the row remounts. */
export function hydrateToolOutput(threadId: ThreadId, block: ToolBlock, options?: { quiet?: boolean }): Promise<void> {
  return toolOutput.hydrate(threadId, block, options)
}

// ---- turn diffs (`loadDiff`, `loadFileDiff`) ----

export const DIFF_RETENTION = { entries: 1024, bytes: 8 * 1024 * 1024 } as const
export const PATCH_RETENTION = { entries: 256, bytes: 16 * 1024 * 1024 } as const
export const CHILD_THREAD_RETENTION = { entries: 64, bytes: 4 * 1024 * 1024 } as const
const DIFF_VERSION_RETENTION = { entries: 256, bytes: 256 * 16 } as const
const EARLIER_ERROR_LIMIT = 64

/** Estimated retained bytes of one turn diff record (metadata files plus any patch text). */
function estimateDiffBytes(diff: Diff | null): number {
  if (!diff) return 0
  let bytes = 128 + (diff.from.length + diff.to.length + diff.patch.length) * 2
  for (const file of diff.files) {
    bytes += 96 + (file.path.length + (file.old_path?.length ?? 0) + (file.repo?.length ?? 0)) * 2
  }
  for (const repo of diff.repos ?? []) bytes += 96 + (repo.repo.length + repo.from.length + repo.to.length) * 2
  return bytes
}

const pinnedDiffs = new Map<string, number>()
const diffs = new BoundedRetention<string, Diff | null>({
  maxEntries: DIFF_RETENTION.entries,
  maxBytes: DIFF_RETENTION.bytes,
  weigh: (diff, key) => key.length * 2 + 64 + estimateDiffBytes(diff),
  isPinned: key => pinnedDiffs.has(key),
  protectedOwners: shownThreadIds,
})
const threadDiffVersions = new BoundedRetention<string, number>({
  maxEntries: DIFF_VERSION_RETENTION.entries,
  maxBytes: DIFF_VERSION_RETENTION.bytes,
  weigh: () => 16,
  protectedOwners: shownThreadIds,
})
// Invalidate only requests that are in flight. Evicting an old generation counter
// could otherwise make a pre-revert response look current again.
const patchLoads = new Set<{ scope: string }>()
const diffCell = createCell(0)
const diffLoads = new Map<string, number>()
let diffLoadToken = 0
const diffReads = new DeferredReads(4)

const diffKey = (scope: string, turnId: TurnId) => `${scope}:${turnId}`
function bumpThreadDiffVersion(threadId: ThreadId) {
  threadDiffVersions.set(threadId, (threadDiffVersions.peek(threadId) ?? 0) + 1, threadId)
}

/** Seed a loaded turn diff in tests without issuing an RPC. */
export function setLoadedTurnDiffForTest(threadId: ThreadId, turnId: TurnId, diff: Diff | null) {
  const key = diffKey(threadScope(threadId), turnId)
  if (diff === null) diffs.delete(key)
  else diffs.set(key, diff, threadId)
  bumpThreadDiffVersion(threadId)
  diffCell.set(diffCell.get() + 1)
}

/** Read an already-fetched turn diff synchronously without triggering an RPC. */
export function loadedTurnDiff(threadId: ThreadId | null | undefined, turnId: TurnId): Diff | undefined {
  if (!threadId) return undefined
  return diffs.peek(diffKey(threadScope(threadId), turnId)) ?? undefined
}

/** Re-render only when a fetched diff resolves or resets for `threadId`. */
export function useThreadDiffVersion(threadId: ThreadId | null | undefined): number {
  return useSyncExternalStore(diffCell.subscribe, () => (threadId ? (threadDiffVersions.peek(threadId) ?? 0) : 0))
}

export function useTurnDiff(threadId: ThreadId, turnId: TurnId, enabled: boolean): Diff | undefined {
  const scope = threadScope(threadId)
  const key = diffKey(scope, turnId)
  const diff = useSyncExternalStore(diffCell.subscribe, () => diffs.peek(key))
  // A mounted card keeps its diff even when other threads fill the cache.
  useEffect(() => {
    pin(pinnedDiffs, key)
    return () => { unpin(pinnedDiffs, key); diffs.trim() }
  }, [key])
  const client = liveClient(threadId)
  if (enabled && client && !diffs.has(key) && !diffLoads.has(key)) {
    const token = ++diffLoadToken
    diffLoads.set(key, token)
    const owner = activeEnvironment()
    const session = getThreadSession(threadId)
    const valid = () => owner === activeEnvironment() && diffLoads.get(key) === token && client === liveClient(threadId) && session === getThreadSession(threadId)
    // A fast thread switch used to stack another 30 metadata reads on the
    // startup burst and exhaust the daemon's request lane. Newest queued rows
    // go first; closed sessions never issue their queued reads.
    void diffReads.run(() => valid() ? client.call('threads.diff', { thread_id: threadId, turn_id: turnId, include_patch: false }) : Promise.resolve(null))
      .then(d => { if (valid()) { diffs.set(key, d, threadId); bumpThreadDiffVersion(threadId) } })
      .catch(() => { if (valid()) { diffs.set(key, null, threadId); bumpThreadDiffVersion(threadId) } }) // no git, no diff
      .finally(() => {
        if (diffLoads.get(key) === token) diffLoads.delete(key)
        diffCell.set(diffCell.get() + 1)
      })
  }
  return diff ?? undefined
}

export function loadFileDiff(threadId: ThreadId, path: string, turnId: TurnId): Promise<Diff> {
  return rpc(threadId).call('threads.diff', { thread_id: threadId, turn_id: turnId, include_patch: true, path })
}

/** The card's file row is the header (`FileDiffBody` has none), so the native
 *  diff gets only the hunks: no file header or "New file" notice of its own. */
function hunksOnly(patch: string): string {
  const start = patch.search(/^@@ /m)
  return start < 0 ? patch : patch.slice(start)
}

export interface FilePatch {
  text: string
  truncated: boolean
}
const patches = new BoundedRetention<string, FilePatch>({
  maxEntries: PATCH_RETENTION.entries,
  maxBytes: PATCH_RETENTION.bytes,
  weigh: (patch, key) => key.length * 2 + 64 + patch.text.length * 2,
  protectedOwners: shownThreadIds,
})
const patchKey = (scope: string, turnId: TurnId, path: string) => `${scope}:${turnId}:${path}`

/** A file's loaded patch, kept across row remounts (virtual list, disclosures). */
export const filePatch = (threadId: ThreadId, turnId: TurnId, path: string): FilePatch | null =>
  patches.get(patchKey(threadScope(threadId), turnId, path)) ?? null

export async function loadFilePatch(threadId: ThreadId, path: string, turnId: TurnId): Promise<FilePatch> {
  const owner = activeEnvironment()
  const scope = threadScope(threadId)
  const session = getThreadSession(threadId)
  const request = { scope }
  patchLoads.add(request)
  try {
    const result = await loadFileDiff(threadId, path, turnId)
    const patch = { text: hunksOnly(result.patch ?? ''), truncated: !!result.patch_truncated }
    if (patchLoads.has(request) && owner === activeEnvironment() && session === getThreadSession(threadId)) {
      patches.set(patchKey(scope, turnId, path), patch, threadId)
    }
    return patch
  } finally {
    patchLoads.delete(request)
  }
}

export async function revertTo(threadId: ThreadId, turnId: TurnId, restoreFiles = true) {
  const paneId = getFocusedPaneId()
  const generation = getPane(paneId)?.generation
  const owner = activeEnvironment()
  const scope = threadScope(threadId)
  const result = await rpc(threadId).call('threads.revert', { thread_id: threadId, turn_id: turnId, restore_files: restoreFiles })
  if (owner !== activeEnvironment()) return result
  const prefix = `${scope}:`
  diffs.deleteWhere(key => key.startsWith(prefix))
  patches.deleteWhere(key => key.startsWith(prefix))
  for (const key of [...diffLoads.keys()]) if (key.startsWith(prefix)) diffLoads.delete(key)
  for (const request of patchLoads) if (request.scope === scope) patchLoads.delete(request)
  bumpThreadDiffVersion(threadId)
  diffCell.set(diffCell.get() + 1)
  if (getPane(paneId)?.generation === generation) void reloadPaneThread(paneId, threadId)
  return result
}

/** Re-sends the thread's latest user message for a fresh reply. The daemon
 *  guards double-clicks: a second call while the regeneration runs returns
 *  the same turn instead of sending again. */
export async function regenerateReply(threadId: ThreadId) {
  return rpc(threadId).call('threads.regenerate', { thread_id: threadId })
}

/** Forks the thread from a settled turn (or the whole thread when `turnId`
 *  is null) into a new thread; the source is never changed. Returns the
 *  fork so the caller can open it. */
export async function forkThread(threadId: ThreadId, turnId: TurnId | null, environment: ForkEnvironment) {
  return rpc(threadId).call('threads.fork', { thread_id: threadId, turn_id: turnId, environment, side_chat: false, operation_id: crypto.randomUUID() })
}

// ---- earlier history (`loadEarlier`) ----

export const earlierError = createCell<string | null>(null)
const earlierErrors = new Map<string, ReturnType<typeof createCell<string | null>>>()
const earlierLoads = new WeakMap<NonNullable<ReturnType<typeof historySession>>, Promise<boolean>>()

/** Drop the oldest inactive, unsubscribed error cells: empty cells first, then errors. A visible or subscribed error stays. */
function trimEarlierErrors(limit = EARLIER_ERROR_LIMIT) {
  if (earlierErrors.size <= limit) return
  const shown = shownThreadSyncKeys()
  const evictable = (key: string, cell: ReturnType<typeof createCell<string | null>>) => cell.subscriberCount === 0 && !shown.has(key)
  for (const pass of [0, 1] as const) {
    for (const [key, cell] of earlierErrors) {
      if (earlierErrors.size <= limit) return
      if (!evictable(key, cell) || (pass === 0 && cell.get() !== null)) continue
      earlierErrors.delete(key)
    }
  }
}

function errorFor(id: string) {
  const existing = earlierErrors.get(id)
  if (existing) return existing
  trimEarlierErrors(EARLIER_ERROR_LIMIT - 1)
  const cell = createCell<string | null>(null)
  earlierErrors.set(id, cell)
  return cell
}
export function useEarlierError() {
  const key = useApp(s => s.selectedId && threadSyncKey(s.selectedId, s.selectedMachineId))
  const cell = key ? errorFor(key) : earlierError
  return useSyncExternalStore(cell.subscribe, cell.get)
}
/** Shared paging per thread; each pane retains its own virtual-list anchor.
 *  Resolves true when the page left the oldest turn as it was (no new turn,
 *  prompt still missing): the reader at the top saw nothing new. */
export function loadEarlier(paneId = getFocusedPaneId()): Promise<boolean> {
  const { selectedId: threadId, selectedMachineId: machine } = getPaneState(paneId)
  if (!threadId) return Promise.resolve(false)
  const session = historySession(threadId, machine)
  if (!session) return Promise.resolve(false)
  const pending = earlierLoads.get(session)
  if (pending) return pending
  const base = session.open
  if (!base.loaded || base.nextBeforeSeq == null || base.loadingEarlier) return Promise.resolve(false)
  const cursor = base.nextBeforeSeq
  const owner = activeEnvironment(), client = sessionClient(session)
  const error = errorFor(threadSyncKey(threadId, machine))
  if (!client) { error.set('Not connected'); return Promise.resolve(false) }
  const events: ThreadEvent[] = []
  const stop = onThreadEvent((id, event, source) => { if (id === threadId && source === machine) events.push(event) })
  error.set(null)
  setSessionOpen(threadId, machine, { ...base, loadingEarlier: true })
  const valid = () => owner === activeEnvironment() && client === sessionClient(session) && historySession(threadId, machine) === session
  const prefetched = session.history.take(base)
  const request = () => client.call('threads.get', {
    thread_id: threadId, include_tool_output: false, defer_tool_stream: true,
    ...EARLIER_HISTORY_PAGE, before_seq: cursor, through_seq: base.lastSeq,
  })
  const pendingLoad: Promise<boolean> = (prefetched ? prefetched.then(page => page ?? (valid() ? request() : null)) : request()).then(page => {
    if (!page || !valid()) return false
    const started = performance.now()
    const next = prependThreadHistory(base, page, events.filter(event => event.seq > base.lastSeq), session.open)
    startupMark('history-projected', { cursor, durationMs: performance.now() - started, entries: page.transcript.length })
    setSessionOpen(threadId, machine, next)
    memoryStep('history-page', { id: threadId, entries: page.transcript.length, blocks: next.blocks.length })
    startupMark('history-ready', { cursor: base.nextBeforeSeq, entries: page.transcript.length })
    primeThreadHistory(threadId, machine)
    return next.nextBeforeSeq != null && historyPageShowedNothing(historyTop(base.blocks), historyTop(next.blocks))
  }).catch(reason => {
    if (!valid()) return false
    error.set(problemSentence(reason, { action: 'load earlier messages' }))
    setSessionOpen(threadId, machine, { ...session.open, loadingEarlier: false })
    return false
  }).finally(() => { stop(); earlierLoads.delete(session) })
  earlierLoads.set(session, pendingLoad)
  startupMark('history-start', { cursor: base.nextBeforeSeq, prefetched: !!prefetched })
  return pendingLoad
}

// ---- paced live updates ----

/** Streaming deltas arrive tens of times a second and every commit makes GPUI
 *  lay out the whole window. The transcript reads blocks through this pace: a
 *  change after a quiet spell commits at once, a burst commits at most every
 *  PACE_MS (the desktop's smooth stream commits every 32ms for the same reason). */
export const PACE_MS = 66

export function usePacedBlocks(): Block[] {
  const pane = usePaneAccess()
  const threadId = useApp(s => s.selectedId)
  const [frame, setFrame] = useState(() => ({ threadId: pane.get().selectedId, blocks: pane.get().open.blocks }))
  useEffect(() => {
    const topology = createStreamTopology()
    let shown = pane.get().open.blocks
    let shownPending = pendingFor(pane.get().selectedId)
    let last = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = (next = pane.get().open.blocks) => {
      clearTimeout(timer)
      timer = undefined
      last = Date.now()
      shown = next
      const threadId = pane.get().selectedId
      // Optimistic sends (`composer/pending.ts`) join as user blocks until the daemon's own block with their id arrives.
      shownPending = pendingFor(threadId)
      const settled = settledPending(shown, shownPending)
      if (settled.length && threadId) queueMicrotask(() => { for (const id of settled) removePending(threadId, id) })
      const merged = withPending(shown, shownPending)
      const blocks = process.env.KOKO_STREAM_ISOLATE === '0' ? merged : topology(merged)
      setFrame(previous => previous.threadId === threadId && previous.blocks === blocks ? previous : { threadId, blocks })
    }
    const stop = pane.frozen ? () => {} : subscribe(() => {
      if (timer) return
      const next = pane.get().open.blocks
      if (next === shown) return
      const wait = PACE_MS - (Date.now() - last)
      if (wait <= 0) flush(next)
      else timer = setTimeout(flush, wait)
    })
    // A send shows on the frame of its Enter: never paced.
    const stopPending = pane.frozen ? () => {} : subscribePending(() => { if (pendingFor(pane.get().selectedId) !== shownPending) flush() })
    flush()
    return () => {
      stop()
      stopPending()
      clearTimeout(timer)
    }
  }, [pane])
  // Never paint a previous thread’s paced frame under the next thread’s id.
  return frame.threadId === threadId ? frame.blocks : withPending(pane.get().open.blocks, pendingFor(threadId))
}

/** A live row owns its changing text; the transcript above it subscribes only
 * to grouping transitions. Frozen outgoing panes keep their captured blocks. */
export function usePacedAssistant(block: Extract<Block, {kind: 'assistant'}>) {
  const pane = usePaneAccess()
  const [shown, setShown] = useState(block)
  useEffect(() => {
    if (pane.frozen || block.complete || process.env.KOKO_STREAM_ISOLATE === '0') return
    let last = 0, timer: ReturnType<typeof setTimeout> | undefined
    let current = block
    const read = () => {
      const blocks = pane.get().open.blocks
      for (let i = blocks.length - 1; i >= 0; i--) {
        const candidate = blocks[i]!
        if (candidate.id === block.id && candidate.kind === 'assistant' && candidate.turnId === block.turnId) return candidate
      }
      return block
    }
    const flush = (next = read()) => {
      timer = undefined
      last = Date.now()
      current = next
      setShown(next)
    }
    const stop = subscribe(() => {
      if (timer) return
      const next = read()
      if (next === current) return
      const wait = PACE_MS - (Date.now() - last)
      if (wait <= 0) flush(next)
      else timer = setTimeout(flush, wait)
    })
    flush()
    return () => { stop(); clearTimeout(timer) }
  }, [pane, block.id, block.turnId, block.complete])
  return pane.frozen || block.complete || process.env.KOKO_STREAM_ISOLATE === '0' || shown.id !== block.id || shown.turnId !== block.turnId ? block : shown
}

// ---- child threads (subagents and delegations a thread launched) ----

const pinnedChildThreads = new Map<string, number>()
const childThreads = new BoundedRetention<string, { at: number; threads: Thread[] }>({
  maxEntries: CHILD_THREAD_RETENTION.entries,
  maxBytes: CHILD_THREAD_RETENTION.bytes,
  weigh: (entry, key) => 64 + key.length * 2 + estimateRetainedBytes(entry.threads),
  isPinned: key => pinnedChildThreads.has(key),
  protectedOwners: shownThreadIds,
})
const childCell = createCell(0)
const childLoads = new Set<string>()
const EMPTY_THREADS: Thread[] = []
/** Refetch a parent's children when a launch row mounts and the copy is older than this. */
const CHILDREN_STALE_MS = 5000

/** The direct subagent and delegated children of a thread (`threads.list
 *  { parent_thread_id }`, a read), so launch rows can open their thread. */
export function useChildThreads(parentId: ThreadId, enabled: boolean): Thread[] {
  useSyncExternalStore(childCell.subscribe, childCell.get)
  // The children are on the parent's machine: they open there (`openThread(child.id, child.machineId)`).
  const machineId = machineOfThreadId(parentId)
  const key = threadSyncKey(parentId, machineId)
  const cached = childThreads.peek(key)
  const live = useNav(s => s.children)
  useEffect(() => {
    if (!enabled) return
    pin(pinnedChildThreads, key)
    return () => { unpin(pinnedChildThreads, key); childThreads.trim() }
  }, [key, enabled])
  useEffect(() => {
    if (!enabled || childLoads.has(key)) return
    const current = childThreads.peek(key)
    if (current && Date.now() - current.at < CHILDREN_STALE_MS) return
    childLoads.add(key)
    const owner = activeEnvironment()
    rpc(parentId)
      .call('threads.list', { parent_thread_id: parentId })
      .then((result) => { if (owner === activeEnvironment()) childThreads.set(key, { at: Date.now(), threads: machineId ? result.threads.map((child) => ({ ...child, machineId })) : result.threads }, parentId) })
      .catch(() => {})
      .finally(() => {
        childLoads.delete(key)
        if (owner === activeEnvironment()) childCell.set(childCell.get() + 1)
      })
  }, [parentId, key, machineId, enabled])
  return useMemo(() => {
    const merged = new Map((cached?.threads ?? EMPTY_THREADS).map(child => [child.id, child]))
    for (const child of Object.values(live)) if (child.parent_thread_id === parentId) merged.set(child.id, child)
    return [...merged.values()].filter(child => child.status !== 'archived')
  }, [cached, live, parentId])
}

export interface TranscriptStoreCacheStats {
  diffs: RetentionStats
  patches: RetentionStats
  diffVersions: RetentionStats
  childThreads: RetentionStats
  earlierErrors: { entries: number; bytes: number }
  pinnedDiffs: number
  pinnedChildThreads: number
}

/** Retained entry and estimated byte counts of the transcript store's bounded caches. */
export function transcriptStoreCacheStats(): TranscriptStoreCacheStats {
  let earlierErrorBytes = 0
  for (const cell of earlierErrors.values()) earlierErrorBytes += 64 + (cell.get()?.length ?? 0) * 2
  return {
    diffs: diffs.stats(),
    patches: patches.stats(),
    diffVersions: threadDiffVersions.stats(),
    childThreads: childThreads.stats(),
    earlierErrors: { entries: earlierErrors.size, bytes: earlierErrorBytes },
    pinnedDiffs: pinnedDiffs.size,
    pinnedChildThreads: pinnedChildThreads.size,
  }
}

addMemoryContext('transcriptCaches', transcriptStoreCacheStats)

