// Find in thread (#297, #559): one session per pane. The bar edits `query` and an optional date range; a light debounce
// sends `threads.find` to the thread's own daemon (another machine's thread goes to that machine), which searches the
// whole stored history and returns one page plus the honest total. Stepping or picking a result moves `index` and
// publishes a `FindTarget`; the transcript pages the target in, scrolls to it, and the one block that holds it draws
// the active match. Rows read the session through `useFind` selectors, so only what a change affects renders.
import { useSyncExternalStore } from 'react'
import type { ThreadFindHit } from '../../../../packages/koko-client/src/types.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { threadClient, usePaneId } from '../state.ts'
import { firstIndexFrom, stepIndex, targetOf, type FindTarget } from './model.ts'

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
  sessions.set(paneId, { threadId, query: session?.query ?? '', from: session?.from ?? '', to: session?.to ?? '', searched: '', searchedKey: '', status: 'idle', failure: null, hits: [], truncated: false, total: null, paging: false, index: -1, target: null, focusGeneration: 1 })
  emit()
  if (session && hasFindCriteria(session.query, session.from, session.to)) search(paneId)
}

export function closeFind(paneId: string) {
  if (!sessions.has(paneId)) return
  clearTimeout(timers.get(paneId))
  timers.delete(paneId)
  requests.delete(paneId)
  sessions.delete(paneId)
  emit()
}

const cleared = { searched: '', searchedKey: '', hits: [] as ThreadFindHit[], truncated: false, total: null, paging: false, index: -1, target: null, status: 'idle' as const, failure: null }

/** A field changed: search after a short pause, or clear when nothing is left to search for. */
function criteriaChanged(paneId: string) {
  const session = sessions.get(paneId)
  if (!session) return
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

function search(paneId: string, page?: { offset: number; selectNext?: boolean }) {
  timers.delete(paneId)
  const session = sessions.get(paneId)
  if (!session || !hasFindCriteria(session.query, session.from, session.to)) return
  const { threadId, query, from, to } = session
  const range = findRange(from, to)
  if (!range) { update(paneId, { status: 'failed', failure: 'Check the dates', searched: query, searchedKey: findKey(query, from, to), hits: [], truncated: false, total: null, paging: false, index: -1, target: null }); return }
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
    if (page) {
      const hits = [...current.hits, ...result.hits]
      const index = page.selectNext && current.index + 1 < hits.length ? current.index + 1 : current.index
      update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits, truncated: !!result.truncated, total: result.total ?? current.total, paging: false, index, target: page.selectNext ? targetOf(hits, index, ++generation) : current.target })
      return
    }
    const index = firstIndexFrom(result.hits, readingSeq.get(paneId)?.() ?? null)
    update(paneId, { status: 'done', failure: null, searched: query, searchedKey: key, hits: result.hits, truncated: !!result.truncated, total: result.total ?? null, paging: false, index, target: targetOf(result.hits, index, ++generation) })
  }, (error: unknown) => {
    if (requests.get(paneId) !== id) return
    const view = describeProblem(error, { action: 'search this thread' })
    if (view.detail) console.warn(`${view.title}: ${view.detail}`)
    // A failed further page keeps the results already shown; a failed search shows the failure.
    if (page) { update(paneId, { paging: false, failure: view.title }); return }
    update(paneId, { status: 'failed', failure: view.title, searched: query, searchedKey: key, hits: [], truncated: false, total: null, paging: false, index: -1, target: null })
  })
}

/** Load the next page of results, when the total says more exist. */
export function loadMoreFind(paneId: string) {
  const session = sessions.get(paneId)
  if (!session?.truncated || session.paging || session.status === 'searching') return
  search(paneId, { offset: session.hits.length })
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
    search(paneId, { offset: session.hits.length, selectNext: true })
    return true
  }
  const index = stepIndex(session.index, session.hits.length, backwards)
  update(paneId, { index, target: targetOf(session.hits, index, ++generation) })
  return true
}

/** The bar's count: "3 of 41" against the whole-history total, "Searching…" while the daemon looks. */
export function findCount(session: Pick<FindSession, 'query' | 'from' | 'to' | 'searchedKey' | 'status' | 'hits' | 'truncated' | 'total' | 'index' | 'failure'>): string {
  if (!hasFindCriteria(session.query, session.from, session.to)) return ''
  if (session.status === 'failed') return session.failure ?? ''
  if (session.searchedKey !== findKey(session.query, session.from, session.to)) return session.hits.length ? countLabel(session) : session.status === 'searching' ? 'Searching…' : ''
  if (!session.hits.length) return session.status === 'searching' ? 'Searching…' : 'No results'
  return countLabel(session)
}
const countLabel = ({ hits, truncated, total, index }: Pick<FindSession, 'hits' | 'truncated' | 'total' | 'index'>) =>
  `${Math.max(0, index) + 1} of ${total ?? hits.length}${total == null && truncated ? '+' : ''}`
