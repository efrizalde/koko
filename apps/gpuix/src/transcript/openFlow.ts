// Opening a thread's transcript stream (#248, `perf/instant-load-2026-11`). Headless: no native or React imports, so
// the bench replays exactly this code.
//
// - A cached copy (disk cache, prefetch, a lingering session) is shown first. On a daemon that answers `gap_snapshot`,
//   the stream resumes from the cached cursor: the daemon replays the few events since, or sends one fresh page when
//   the gap is large. No `threads.get` at all.
// - Without a usable cache: `events.subscribe` and `threads.get` go out together on the same socket. Live events are
//   buffered until the page arrives; those at or below the page's `thread.last_seq` are dropped. The page's `as_of_seq`
//   must cover the subscription's `head_seq`; otherwise (and on daemons without `as_of_seq`) the gap is read with
//   `events.range` before the buffered events are applied.
// - A daemon known not to have either (0.21.6-0.21.8, no list cursor) keeps the old order: page, then subscribe.
// - A chat restored at a cold local start (#530) shows its cached copy, then checks the already in-flight thread
//   index within a short bound: an unchanged idle row resumes from the cached cursor with no page request, and
//   anything else (changed, omitted, unverifiable, a daemon without list cursors, a stalled index) falls back to
//   the page. Warm restores and manual selections never wait on the index; their page fetch stays parallel to it.
//
// Rows that did not change keep their objects when a page replaces a cached copy, so nothing remounts.
import type { KokoClient, Subscription } from '../../../../packages/koko-client/src/client.ts'
import { FIRST_PAGE_BUDGET } from '../../../../packages/koko-client/src/historyPaging.ts'
import { applyEvent, seedFromGet, type Block, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread, ThreadEvent, ThreadsGetParams, ThreadsGetResult } from '../../../../packages/koko-client/src/types.ts'

/** The first page: sized by turns and bytes on new daemons, 120 rows on old ones. */
export const firstPageParams = (threadId: string): ThreadsGetParams => ({
  thread_id: threadId, transcript_limit: 120, page_budget: { ...FIRST_PAGE_BUDGET }, include_tool_output: false,
})

export type OpenSource = 'cache' | 'daemon' | 'snapshot'
export interface OpenHandlers {
  /** The state the stream folds into (the session's, which history paging also changes). */
  get(): ThreadState
  /** A new state: a seed (cache, page or snapshot) or one folded event. */
  set(next: ThreadState, source: OpenSource | 'event', event?: ThreadEvent): void
  /** Whether a `threads.get` page or snapshot said the daemon has `as_of_seq` (remembered per client by the caller). */
  learned?(capable: boolean): void
}
/** The startup thread index a cold restore checks: its rows, and whether the daemon answered with a list cursor. */
export interface StartupThreadIndex {
  capable: boolean
  threads: readonly Thread[]
}
/** How long a cold restore waits on the in-flight index before falling back to the page. */
export const STARTUP_INDEX_WAIT_MS = 350
/** Buffered live events folded per turn before yielding to input; small opens drain in one pass. */
export const DRAIN_BATCH = 128
const DRAIN_BUDGET_MS = 4
export interface OpenOptions {
  threadId: string
  /** A copy to show first, and to resume from when the daemon is capable. */
  cached?: { lastSeq: number; data: ThreadState }
  /** true: the daemon answers `as_of_seq` and `gap_snapshot`; false: known not to; undefined: not known yet. */
  capable?: boolean
  /**
   * A cold-start restore only: the in-flight thread index to verify the cached copy against before resuming.
   * Absent on warm restores and manual selections, which open at once. `boundMs` overrides the wait bound (tests).
   */
  startupIndex?: { index: Promise<StartupThreadIndex | null>; boundMs?: number }
}
export interface OpenStream {
  /** Settles when the content shown is the daemon's (a page, a snapshot, or an acknowledged resume); rejects when the page failed. */
  ready: Promise<void>
  /** Settles when the stream is live too: subscribed, replay finished, buffered events applied. */
  live: Promise<void>
  /** Rows came from the daemon (a page, a snapshot, or a resumed replay). */
  readonly fresh: boolean
  /** Unsubscribe and apply nothing more; `ready` and `live` settle. */
  stop(): void
  /** No pane shows this thread (paused) or one does again: a paused stream reads no snapshot on reconnect (#434). */
  setPaused(paused: boolean): void
}

const rowKey = (block: Block) => `${block.kind}:${block.id}`
/** `next` with every row that is unchanged from `previous` replaced by the previous object (row identity). */
export function keepRowIdentity(previous: ThreadState, next: ThreadState): ThreadState {
  if (!previous.blocks.length) return next
  const byKey = new Map(previous.blocks.map(block => [rowKey(block), block]))
  let reused = 0
  const blocks = next.blocks.map(block => {
    const old = byKey.get(rowKey(block))
    if (old && sameBlock(old, block)) { reused++; return old }
    return block
  })
  return reused ? { ...next, blocks } : next
}

function sameBlock(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameBlock(a[i], b[i])) return false
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  if (keysA.length !== Object.keys(objB).length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k) || !sameBlock(objA[k], objB[k])) return false
  }
  return true
}

const seedOver = (current: ThreadState, page: ThreadsGetResult) => keepRowIdentity(current, seedFromGet(page, current))

export function openThreadStream(owner: KokoClient, options: OpenOptions, h: OpenHandlers): OpenStream {
  const { threadId, cached } = options
  let stopped = false
  let fresh = false
  let sub: Subscription | undefined
  let resolveReady!: () => void, rejectReady!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  let resolveLive!: () => void, rejectLive!: (error: unknown) => void
  const live = new Promise<void>((resolve, reject) => { resolveLive = resolve; rejectLive = reject })
  // Callers that ignore either must not see an unhandled rejection.
  ready.catch(() => {}); live.catch(() => {})
  /** Highest event folded; events at or below it are already in the state. */
  let applied = 0
  /** Live events wait here until the page and any gap read are in, and while a large backlog drains. */
  let buffer: ThreadEvent[] | null = []
  /** Clears the drain timer and settles a pending cooperative drain. */
  let cancelDrain: (() => void) | undefined
  const fail = (error: unknown) => {
    stopped = true
    cancelDrain?.()
    buffer = null
    sub?.unsubscribe()
    rejectReady(error)
    rejectLive(error)
  }
  /** Stopped: nothing more is applied, and whoever awaits the open is released. */
  const halt = () => {
    stopped = true
    cancelDrain?.()
    buffer = null
    sub?.unsubscribe()
    resolveReady()
    resolveLive()
  }

  const fold = (event: ThreadEvent) => {
    if (stopped || event.seq <= applied) return
    applied = event.seq
    h.set(applyEvent(h.get(), event), 'event', event)
  }
  const deliver = (event: ThreadEvent) => {
    if (stopped) return
    if (buffer) buffer.push(event)
    else fold(event)
  }
  // Yield to input between slices. A live queue grows while we yield, whereas a
  // gap page must finish before any buffered live event can advance the cursor.
  const drain = async (queue: ThreadEvent[]) => {
    let read = 0
    while (!stopped && read < queue.length) {
      const deadline = performance.now() + DRAIN_BUDGET_MS
      const end = Math.min(queue.length, read + DRAIN_BATCH)
      while (!stopped && read < end) {
        fold(queue[read++]!)
        if (performance.now() >= deadline) break
      }
      if (stopped || read === queue.length) break
      if (read >= 1024 && read * 2 >= queue.length) {
        queue.splice(0, read)
        read = 0
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 0)
        cancelDrain = () => { clearTimeout(timer); resolve() }
      })
      cancelDrain = undefined
    }
    // Switch to direct delivery synchronously, ahead of the next microtask.
    if (queue === buffer) buffer = null
  }

  if (cached) h.set({ ...cached.data, loaded: true, loadingEarlier: false }, 'cache')

  let subscribed = false
  let paused = false
  const stream: OpenStream = {
    ready, live, get fresh() { return fresh || subscribed }, stop: halt,
    setPaused: next => { paused = next; if (!stopped) sub?.setPaused?.(next) },
  }
  /** A subscription made after the pane already left starts paused. */
  const adoptSub = () => { if (stopped) sub?.unsubscribe(); else if (paused) sub?.setPaused?.(true) }

  // ---- resume from the cached cursor: no page at all ----
  const startResume = () => {
    applied = cached!.lastSeq
    buffer = null
    sub = owner.subscribeEvents(
      { thread_id: threadId, after_seq: cached!.lastSeq, include_tool_output: false, gap_snapshot: firstPageParams(threadId) },
      fold,
      (_head, replay) => { subscribed = true; fresh = true; resolveReady(); if (!replay.supported) resolveLive() },
      () => { resolveReady(); resolveLive() },
      (snapshot, _head) => {
        if (stopped) return
        applied = snapshot.thread.last_seq
        fresh = true
        h.learned?.(true)
        h.set(seedOver(h.get(), snapshot), 'snapshot')
      },
    )
    adoptSub()
  }

  // ---- the old order, for daemons known to answer neither ----
  const startOldOrder = () => {
    void (async () => {
      try {
        const page = await owner.call('threads.get', firstPageParams(threadId))
        if (stopped) return
        applied = page.thread.last_seq
        buffer = null
        fresh = true
        h.set(seedOver(h.get(), page), 'daemon')
        resolveReady()
        sub = owner.subscribeEvents(
          { thread_id: threadId, after_seq: page.thread.last_seq, include_tool_output: false },
          fold,
          (_head, replay) => { if (!replay.supported) resolveLive() },
          () => resolveLive(),
        )
        adoptSub()
      } catch (error) { fail(error) }
    })()
  }

  // ---- one round trip: subscribe and read the page together ----
  const startPageTogether = () => {
    let head: number | undefined
    let liveReady = false
    let onHead: (() => void) | undefined
    sub = owner.subscribeEvents(
      { thread_id: threadId, include_tool_output: false },
      deliver,
      (headSeq, replay) => { head = headSeq; if (!replay.supported) liveReady = true; onHead?.() },
      () => { liveReady = true; onHead?.() },
    )
    adoptSub()
    const headKnown = () => new Promise<void>(resolve => { if (head !== undefined) resolve(); else onHead = () => { if (head !== undefined) resolve() } })
    const liveNow = () => new Promise<void>(resolve => {
      if (liveReady) return resolve()
      const previous = onHead
      onHead = () => { previous?.(); if (liveReady) resolve() }
    })
    void (async () => {
      try {
        const page = await owner.call('threads.get', firstPageParams(threadId))
        if (stopped) return
        h.learned?.(page.as_of_seq !== undefined)
        applied = page.thread.last_seq
        fresh = true
        // The page is drawn at once; events wait until it is known to cover the subscription's start.
        h.set(seedOver(h.get(), page), 'daemon')
        resolveReady()
        await headKnown()
        if (stopped) return
        if (page.as_of_seq === undefined || page.as_of_seq < head!) {
          // Events between the page and the subscription's start may be in neither: read them.
          for (let more = true; more && !stopped;) {
            const range = await owner.call('events.range', { thread_id: threadId, after_seq: applied, limit: 500 })
            await drain(range.events)
            more = range.has_more && range.events.length > 0
          }
        }
        if (stopped) return
        if (buffer) await drain(buffer)
        if (stopped) return
        await liveNow()
        resolveLive()
      } catch (error) { fail(error) }
    })()
  }

  /** The page, in the order this daemon is known to answer. */
  const startPage = (capable: boolean | undefined) => { if (capable === false) startOldOrder(); else startPageTogether() }

  // ---- a cold restore verifies its cached copy against the in-flight index first (#530) ----
  // The copy is already on screen; only the resume decision waits, and only within the bound. Every doubt
  // (a changed or omitted row, a daemon without list cursors, a failed or stalled index) takes the page.
  const cachedThread = cached?.data.thread
  if (cached && cachedThread?.id === threadId && cachedThread.status === 'idle' && options.startupIndex && options.capable !== false) {
    const { index, boundMs = STARTUP_INDEX_WAIT_MS } = options.startupIndex
    void (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const snapshot = await Promise.race([
        index.catch(() => null),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), boundMs); (timer as { unref?: () => void }).unref?.() }),
      ]).finally(() => clearTimeout(timer))
      if (stopped) return
      const row = snapshot?.capable ? snapshot.threads.find(thread => thread.id === threadId) : undefined
      const unchanged = !!row && row.status === cachedThread.status
        && row.last_seq === cached.lastSeq && row.last_seq === cachedThread.last_seq
        && row.updated_at === cachedThread.updated_at
      if (unchanged) { h.learned?.(true); startResume() }
      else startPage(snapshot ? snapshot.capable : options.capable)
    })()
    return stream
  }

  if (cached && options.capable === true) startResume()
  else startPage(options.capable)
  return stream
}
