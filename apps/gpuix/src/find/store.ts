// Find in thread (#297, #559): one session per pane. The bar edits `query` and an optional date range; a light debounce
// sends `threads.find` to the thread's own daemon (another machine's thread goes to that machine), which searches the
// whole stored history and returns one page plus the honest total. Stepping or picking a result moves `index` and
// publishes a `FindTarget`; the transcript pages the target in, scrolls to it, and the one block that holds it draws
// the active match. Rows read the session through `useFind` selectors, so only what a change affects renders.
import { useSyncExternalStore } from 'react'
import type { ThreadFindHit } from '../../../../packages/koko-client/src/types.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { threadClient, usePaneId } from '../state.ts'
import { firstIndexFrom, resolveSearchHit, searchHitPageDirection, stepIndex, targetOf, type FindTarget, type SearchJumpTarget } from './model.ts'

/** Typing settles this long before a search is sent. */
export const FIND_DEBOUNCE_MS = 120
/** Hits per page; more load by offset while the daemon's total says they exist. */
export const FIND_LIMIT = 500

/** The criteria a search runs for, as one comparable key. */
export const findKey = (query: string, from: string, to: string) => JSON.stringify([query, from, to])
/** Whether the criteria search for anything: a keyword, a date range, or both. */
export const hasFindCriteria = (query: string, from: string, to: string) => !!query || !!from || !!to

/** A `YYYY-MM-DD` day at local midnight, or null when it is not a real day. */
export function findDay(day: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3]) ? date : null
}

/** The daemon range for the bar's inclusive days: from the first day's midnight to the day after the last. */
export function findRange(from: string, to: string): { from_at?: string; to_at?: string } | null {
  const start = from ? findDay(from) : null
  const end = to ? findDay(to) : null
  if ((from && !start) || (to && !end)) return null
  if (start && end && start > end) return null
  const range: { from_at?: string; to_at?: string } = {}
  if (start) range.from_at = start.toISOString()
  if (end) { const next = new Date(end); next.setDate(next.getDate() + 1); range.to_at = next.toISOString() }
  return range
}

export interface FindSession {
  threadId: string
  query: string
  /** Inclusive first day, `YYYY-MM-DD` local, or ''. */
  from: string
  /** Inclusive last day, `YYYY-MM-DD` local, or ''. */
  to: string
  /** The query the hits are for, for highlighting (the fields may already hold newer criteria). */
  searched: string
  /** The criteria key the hits are for. */
  searchedKey: string
  status: 'idle' | 'searching' | 'done' | 'failed'
  /** A plain headline for a failed search. */
  failure: string | null
  hits: ThreadFindHit[]
  /** Rank of `hits[0]` among every match; nonzero when a search jump landed in a later window. */
  hitsOffset: number
  truncated: boolean
  /** Every match in the searched history; null when an older daemon did not count. */
  total: number | null
  /** A further page is loading. */
  paging: boolean
  /** The hit the bar points at, -1 before the first jump. */
  index: number
  target: FindTarget | null
  /** Bumped by ⌘F while open: the bar focuses and selects its field. */
  focusGeneration: number
}

type Listener = () => void
const sessions = new Map<string, FindSession>()
const listeners = new Set<Listener>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** The request whose answer may still land, per pane. */
const requests = new Map<string, number>()
let requestSeq = 0
let generation = 0
/** Where the transcript reader is (a row `seq`), so the first jump goes forward from there. */
const readingSeq = new Map<string, () => number | null>()
/** A cross-thread search jump still resolving its message, per pane (#734). */
const pendingJumps = new Map<string, { threadId: string; token: number }>()

function emit() { for (const listener of listeners) listener() }
function update(paneId: string, patch: Partial<FindSession>) {
  const session = sessions.get(paneId)
  if (!session) return
  sessions.set(paneId, { ...session, ...patch })
  emit()
}

export const getFind = (paneId: string): FindSession | null => sessions.get(paneId) ?? null
export function subscribeFind(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener) } }

/** A pane's find session through `select`; the component renders only when the selected value changes. */
export function useFind<T>(select: (session: FindSession | null) => T, paneId?: string): T {
  const fallback = usePaneId()
  const id = paneId ?? fallback
  return useSyncExternalStore(subscribeFind, () => select(sessions.get(id) ?? null))
}

/** The transcript says where its reader is, for the first jump. */
export function setFindReadingPosition(paneId: string, read: (() => number | null) | null) {
  if (read) readingSeq.set(paneId, read)
  else readingSeq.delete(paneId)
}

/** ⌘F: open the pane's bar on its thread, or focus the open one. */
export function openFind(paneId: string, threadId: string) {
  const session = sessions.get(paneId)
  if (session && session.threadId === threadId) { update(paneId, { focusGeneration: session.focusGeneration + 1 }); return }
  pendingJumps.delete(paneId)
  sessions.set(paneId, { threadId, query: session?.query ?? '', from: session?.from ?? '', to: session?.to ?? '', searched: '', searchedKey: '', status: 'idle', failure: null, hits: [], hitsOffset: 0, truncated: false, total: null, paging: false, index: -1, target: null, focusGeneration: 1 })
  emit()
  if (session && hasFindCriteria(session.query, session.from, session.to)) search(paneId)
}

export function closeFind(paneId: string) {
  pendingJumps.delete(paneId)
  if (!sessions.has(paneId)) return
  clearTimeout(timers.get(paneId))
  timers.delete(paneId)
  requests.delete(paneId)
  sessions.delete(paneId)
  emit()
}

const cleared = { searched: '', searchedKey: '', hits: [] as ThreadFindHit[], hitsOffset: 0, truncated: false, total: null, paging: false, index: -1, target: null, status: 'idle' as const, failure: null }

/** A field changed: search after a short pause, or clear when nothing is left to search for. */
function criteriaChanged(paneId: string) {
  const session = sessions.get(paneId)
  if (!session) return
  // Editing the criteria supersedes a jump still resolving.
  pendingJumps.delete(paneId)
  clearTimeout(timers.get(paneId))
  if (!hasFindCriteria(session.query, session.from, session.to)) { requests.delete(paneId); update(paneId, cleared); return }
  timers.set(paneId, setTimeout(() => search(paneId), FIND_DEBOUNCE_MS))
}

export function setFindQuery(paneId: string, query: string) {
  const session = sessions.get(paneId)
  if (!session || session.query === query) return
  update(paneId, { query })
  criteriaChanged(paneId)
}

export function setFindDates(paneId: string, from: string, to: string) {
  const session = sessions.get(paneId)
  if (!session || (session.from === from && session.to === to)) return
  update(paneId, { from, to })
  criteriaChanged(paneId)
}

function search(paneId: string, page?: { offset: number; selectNext?: boolean; selectPrev?: boolean; replace?: boolean }) {
  timers.delete(paneId)
  const session = sessions.get(paneId)
  if (!session || !hasFindCriteria(session.query, session.from, session.to)) return
  const { threadId, query, from, to } = session
  const range = findRange(from, to)
  if (!range) { update(paneId, { status: 'failed', failure: 'Check the dates', searched: query, searchedKey: findKey(query, from, to), hits: [], hitsOffset: 0, truncated: false, total: null, paging: false, index: -1, target: null }); return }
  const key = findKey(query, from, to)
  const id = ++requestSeq
  requests.set(paneId, id)
  update(paneId, page ? { paging: true } : { status: 'searching' })
  const client = threadClient(threadId)
  const params = { thread_id: threadId, query, limit: FIND_LIMIT, ...range, ...(page?.offset ? { offset: page.offset } : {}) }
  const call = client ? client.call('threads.find', params) : Promise.reject(new Error('Not connected'))
  void call.then((result) => {
    if (requests.get(paneId) !== id) return
    const current = sessions.get(paneId)
    if (!current) return
    if (page?.replace) {
      const index = result.hits.length ? 0 : -1
      update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits: result.hits, hitsOffset: 0, truncated: !!result.truncated, total: result.total ?? current.total, paging: false, index, target: targetOf(result.hits, index, ++generation) })
      return
    }
    if (page && page.offset < current.hitsOffset) {
      // The page before a jump window: prepend only the part that precedes it.
      const gap = current.hitsOffset - page.offset
      const hits = [...result.hits.slice(0, gap), ...current.hits]
      const index = page.selectPrev && gap > 0 ? gap - 1 : current.index + Math.min(gap, result.hits.length)
      update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits, hitsOffset: page.offset, truncated: current.truncated, total: result.total ?? current.total, paging: false, index, target: page.selectPrev ? targetOf(hits, index, ++generation) : current.target })
      return
    }
    if (page) {
      const hits = [...current.hits, ...result.hits]
      const index = page.selectNext && current.index + 1 < hits.length ? current.index + 1 : current.index
      update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits, truncated: !!result.truncated, total: result.total ?? current.total, paging: false, index, target: page.selectNext ? targetOf(hits, index, ++generation) : current.target })
      return
    }
    const index = firstIndexFrom(result.hits, readingSeq.get(paneId)?.() ?? null)
    update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits: result.hits, hitsOffset: 0, truncated: !!result.truncated, total: result.total ?? null, paging: false, index, target: targetOf(result.hits, index, ++generation) })
  }, (error: unknown) => {
    if (requests.get(paneId) !== id) return
    const view = describeProblem(error, { action: 'search this thread' })
    if (view.detail) console.warn(`${view.title}: ${view.detail}`)
    // A failed further page keeps the results already shown; a failed search shows the failure.
    if (page) { update(paneId, { paging: false, failure: view.title }); return }
    update(paneId, { status: 'failed', failure: view.title, searched: query, searchedKey: key, hits: [], hitsOffset: 0, truncated: false, total: null, paging: false, index: -1, target: null })
  })
}

/** Load the next page of results, when the total says more exist. */
export function loadMoreFind(paneId: string) {
  const session = sessions.get(paneId)
  if (!session?.truncated || session.paging || session.status === 'searching') return
  search(paneId, { offset: session.hitsOffset + session.hits.length })
}

/** Pick a result from the list: jump to it. */
export function selectFind(paneId: string, index: number) {
  const session = sessions.get(paneId)
  if (!session || index < 0 || index >= session.hits.length) return
  update(paneId, { index, target: targetOf(session.hits, index, ++generation) })
}

/** Enter / ⇧Enter, ⌘G / ⇧⌘G and the arrows: the next or previous hit. Criteria not searched yet search now. */
export function stepFind(paneId: string, backwards: boolean): boolean {
  const session = sessions.get(paneId)
  if (!session || !hasFindCriteria(session.query, session.from, session.to)) return false
  if (session.searchedKey !== findKey(session.query, session.from, session.to) || session.status === 'failed') {
    clearTimeout(timers.get(paneId))
    search(paneId)
    return true
  }
  if (!session.hits.length) return true
  // Past the loaded page, the next hit comes in with its page instead of wrapping early.
  if (!backwards && session.index >= session.hits.length - 1 && session.truncated && !session.paging) {
    search(paneId, { offset: session.hitsOffset + session.hits.length, selectNext: true })
    return true
  }
  // Before a jump window, the previous hit comes in with its page.
  if (backwards && session.index <= 0 && session.hitsOffset > 0 && !session.paging) {
    search(paneId, { offset: Math.max(0, session.hitsOffset - FIND_LIMIT), selectPrev: true })
    return true
  }
  // Wrapping forward from a jump window's end goes to the first match overall.
  if (!backwards && session.index >= session.hits.length - 1 && !session.truncated && session.hitsOffset > 0 && !session.paging) {
    search(paneId, { offset: 0, replace: true })
    return true
  }
  const index = stepIndex(session.index, session.hits.length, backwards)
  update(paneId, { index, target: targetOf(session.hits, index, ++generation) })
  return true
}

/** The bar's count: "3 of 41" against the whole-history total, "Searching…" while the daemon looks. */
export function findCount(session: Pick<FindSession, 'query' | 'from' | 'to' | 'searchedKey' | 'status' | 'hits' | 'hitsOffset' | 'truncated' | 'total' | 'index' | 'failure'>): string {
  if (!hasFindCriteria(session.query, session.from, session.to)) return ''
  if (session.status === 'failed') return session.failure ?? ''
  if (session.searchedKey !== findKey(session.query, session.from, session.to)) return session.hits.length ? countLabel(session) : session.status === 'searching' ? 'Searching…' : ''
  if (!session.hits.length) return session.status === 'searching' ? 'Searching…' : 'No results'
  return countLabel(session)
}
const countLabel = ({ hits, hitsOffset, truncated, total, index }: Pick<FindSession, 'hits' | 'hitsOffset' | 'truncated' | 'total' | 'index'>) =>
  `${hitsOffset + Math.max(0, index) + 1} of ${total ?? hitsOffset + hits.length}${total == null && truncated ? '+' : ''}`

/** Find pages probed at most while resolving one search jump. */
export const MAX_JUMP_PROBES = 24

function jumpFailedToast() {
  void import('../shell/toasts.tsx')
    .then(({ toast }) => toast.warning("Couldn't jump to the matched message", {
      description: 'The thread is open, but that message could not be found. It may have been removed.',
    }))
    .catch(() => {})
}

/** Cancel a pane's pending search jump, if any: a newer navigation supersedes it. */
export function cancelSearchJump(paneId: string) {
  if (!pendingJumps.has(paneId)) return
  pendingJumps.delete(paneId)
  closeFind(paneId)
}

/** Cancel every pending search jump that is not for `threadId` (null cancels all). */
export function cancelSearchJumpsExcept(threadId: string | null) {
  for (const [paneId, pending] of [...pendingJumps]) {
    if (pending.threadId !== threadId) cancelSearchJump(paneId)
  }
}

/**
 * Open a cross-thread search hit at its matched message (#734): seed the
 * pane's find session with the search text, resolve the message through
 * `threads.find` (probing pages by sequence, bounded and cancellable), then
 * publish its target so the transcript pages it in, scrolls to it and
 * highlights the match, exactly like an in-thread find jump. A message that
 * no longer exists (or no longer matches) leaves the thread open and says
 * the jump failed.
 */
export function jumpToSearchHit(paneId: string, threadId: string, jump: SearchJumpTarget) {
  const query = jump.query.trim()
  if (!query || query.includes('\n') || query.includes('\r') || query.length > 1000) { jumpFailedToast(); return }
  clearTimeout(timers.get(paneId))
  timers.delete(paneId)
  const token = ++requestSeq
  requests.set(paneId, token)
  pendingJumps.set(paneId, { threadId, token })
  sessions.set(paneId, {
    threadId, query, from: '', to: '', searched: '', searchedKey: '', status: 'searching', failure: null,
    hits: [], hitsOffset: 0, truncated: false, total: null, paging: false, index: -1, target: null, focusGeneration: 1,
  })
  emit()
  const live = () => pendingJumps.get(paneId)?.token === token && sessions.get(paneId)?.threadId === threadId
  const key = findKey(query, '', '')
  type Page = { offset: number; hits: ThreadFindHit[]; truncated: boolean; total: number | null }
  const probe = async (offset: number): Promise<Page> => {
    const client = threadClient(threadId)
    if (!client) throw new Error('Not connected')
    const result = await client.call('threads.find', { thread_id: threadId, query, limit: FIND_LIMIT, ...(offset ? { offset } : {}) })
    return { offset, hits: result.hits, truncated: !!result.truncated, total: result.total ?? null }
  }
  void (async () => {
    let first: Page | null = null
    try {
      // The snippet is the newest matching message, so after the first page
      // the last page is the likeliest holder; from there, binary-search by
      // sequence. Every probe is one bounded find page.
      let page = await probe(0)
      first = page
      for (let probes = 1; live(); probes++) {
        const index = resolveSearchHit(page.hits, jump)
        if (index >= 0) {
          pendingJumps.delete(paneId)
          update(paneId, {
            status: 'done', failure: null, searched: query, searchedKey: key, hits: page.hits, hitsOffset: page.offset,
            truncated: page.truncated, total: page.total, paging: false, index, target: targetOf(page.hits, index, ++generation),
          })
          return
        }
        if (!page.truncated || probes >= MAX_JUMP_PROBES) break
        if (page.total == null) {
          // An older daemon does not count: walk forward, still bounded.
          page = await probe(page.offset + page.hits.length)
          continue
        }
        const total = page.total
        let low = 0
        let high = total
        // Narrow from the page just read, then probe the last page first.
        const direction = searchHitPageDirection(page.hits, jump.matchedSeq)
        if (direction === 'later') low = page.offset + page.hits.length
        else if (direction === 'earlier') high = page.offset
        else break
        if (probes === 1 && direction === 'later') {
          const last = Math.max(low, total - FIND_LIMIT)
          if (last <= page.offset) break
          page = await probe(last)
          continue
        }
        // Re-derive the bounds from every probe by keeping them on the page:
        // binary search between the ruled-out ranks.
        let lo = low
        let hi = high
        let resolved: Page | null = null
        let resolvedIndex = -1
        while (live() && lo < hi && probes < MAX_JUMP_PROBES) {
          const offset = lo + Math.floor((hi - lo) / 2)
          const next = await probe(offset)
          probes++
          const at = resolveSearchHit(next.hits, jump)
          if (at >= 0) { resolved = next; resolvedIndex = at; break }
          const where = searchHitPageDirection(next.hits, jump.matchedSeq)
          if (where === 'later') lo = Math.max(lo + 1, offset + next.hits.length)
          else if (where === 'earlier') hi = offset
          else break
          if (!next.hits.length) break
        }
        if (!live()) return
        if (resolved) {
          pendingJumps.delete(paneId)
          update(paneId, {
            status: 'done', failure: null, searched: query, searchedKey: key, hits: resolved.hits, hitsOffset: resolved.offset,
            truncated: resolved.truncated, total: resolved.total, paging: false, index: resolvedIndex,
            target: targetOf(resolved.hits, resolvedIndex, ++generation),
          })
        }
        break
      }
      if (!live()) return
      pendingJumps.delete(paneId)
      update(paneId, {
        status: 'done', failure: null, searched: query, searchedKey: key,
        hits: first?.hits ?? [], hitsOffset: 0, truncated: first?.truncated ?? false, total: first?.total ?? null,
        paging: false, index: -1, target: null,
      })
      jumpFailedToast()
    } catch (error) {
      if (!live()) return
      pendingJumps.delete(paneId)
      const view = describeProblem(error, { action: 'search this thread' })
      if (view.detail) console.warn(`${view.title}: ${view.detail}`)
      update(paneId, {
        status: first ? 'done' : 'failed', failure: first ? null : view.title, searched: query, searchedKey: key,
        hits: first?.hits ?? [], hitsOffset: 0, truncated: first?.truncated ?? false, total: first?.total ?? null,
        paging: false, index: -1, target: null,
      })
      jumpFailedToast()
    }
  })()
}
