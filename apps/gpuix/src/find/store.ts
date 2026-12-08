// Find in thread (#297): one session per pane. The bar edits `query`; a light debounce sends `threads.find` to the thread's
// own daemon (another machine's thread goes to that machine), and the hits come back in transcript order. Stepping moves
// `index` and publishes a `FindTarget`; the transcript pages the target in, scrolls to it, and the one block that holds
// it draws the active match. Rows read the session through `useFind` selectors, so only what a change affects renders.
import { useSyncExternalStore } from 'react'
import type { ThreadFindHit } from '../../../../packages/koko-client/src/types.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { threadClient, usePaneId } from '../state.ts'
import { firstIndexFrom, stepIndex, targetOf, type FindTarget } from './model.ts'

/** Typing settles this long before a search is sent. */
export const FIND_DEBOUNCE_MS = 120
/** The most hits one search returns (the daemon's default); the bar shows "500+" past it. */
export const FIND_LIMIT = 500

export interface FindSession {
  threadId: string
  query: string
  /** The query the hits are for (the field may already hold a newer one). */
  searched: string
  status: 'idle' | 'searching' | 'done' | 'failed'
  /** A plain headline for a failed search. */
  failure: string | null
  hits: ThreadFindHit[]
  truncated: boolean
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
  sessions.set(paneId, { threadId, query: session?.query ?? '', searched: '', status: 'idle', failure: null, hits: [], truncated: false, index: -1, target: null, focusGeneration: 1 })
  emit()
  if (session?.query) search(paneId)
}

export function closeFind(paneId: string) {
  if (!sessions.has(paneId)) return
  clearTimeout(timers.get(paneId))
  timers.delete(paneId)
  requests.delete(paneId)
  sessions.delete(paneId)
  emit()
}

/** The field changed: search after a short pause. */
export function setFindQuery(paneId: string, query: string) {
  const session = sessions.get(paneId)
  if (!session || session.query === query) return
  update(paneId, { query, ...(query ? {} : { searched: '', hits: [], truncated: false, index: -1, target: null, status: 'idle' as const, failure: null }) })
  clearTimeout(timers.get(paneId))
  if (!query) { requests.delete(paneId); return }
  timers.set(paneId, setTimeout(() => search(paneId), FIND_DEBOUNCE_MS))
}

function search(paneId: string) {
  timers.delete(paneId)
  const session = sessions.get(paneId)
  if (!session?.query) return
  const { threadId, query } = session
  const id = ++requestSeq
  requests.set(paneId, id)
  update(paneId, { status: 'searching' })
  const client = threadClient(threadId)
  const call = client ? client.call('threads.find', { thread_id: threadId, query, limit: FIND_LIMIT }) : Promise.reject(new Error('Not connected'))
  void call.then((result) => {
    if (requests.get(paneId) !== id) return
    const index = firstIndexFrom(result.hits, readingSeq.get(paneId)?.() ?? null)
    update(paneId, { status: 'done', failure: null, searched: query, hits: result.hits, truncated: !!result.truncated, index, target: targetOf(result.hits, index, ++generation) })
  }, (error: unknown) => {
    if (requests.get(paneId) !== id) return
    const view = describeProblem(error, { action: 'search this thread' })
    if (view.detail) console.warn(`${view.title}: ${view.detail}`)
    update(paneId, { status: 'failed', failure: view.title, searched: query, hits: [], truncated: false, index: -1, target: null })
  })
}

/** Enter / ⇧Enter, ⌘G / ⇧⌘G and the arrows: the next or previous hit. A query that has not been searched yet searches now. */
export function stepFind(paneId: string, backwards: boolean): boolean {
  const session = sessions.get(paneId)
  if (!session?.query) return false
  if (session.searched !== session.query || session.status === 'failed') {
    clearTimeout(timers.get(paneId))
    search(paneId)
    return true
  }
  if (!session.hits.length) return true
  const index = stepIndex(session.index, session.hits.length, backwards)
  update(paneId, { index, target: targetOf(session.hits, index, ++generation) })
  return true
}

/** The bar's count: "3 of 41", "500+" when the daemon stopped there. */
export function findCount(session: Pick<FindSession, 'query' | 'searched' | 'status' | 'hits' | 'truncated' | 'index' | 'failure'>): string {
  if (!session.query) return ''
  if (session.status === 'failed') return session.failure ?? ''
  if (session.searched !== session.query) return session.hits.length ? countLabel(session) : ''
  if (!session.hits.length) return 'No results'
  return countLabel(session)
}
const countLabel = ({ hits, truncated, index }: Pick<FindSession, 'hits' | 'truncated' | 'index'>) => `${Math.max(0, index) + 1} of ${hits.length}${truncated ? '+' : ''}`
