// Side questions (`/btw`, `threads.aside`): asked from a thread's composer while the agent works, answered by a
// helper model from the thread's transcript, and shown on a card above the composer. They live in this window's
// memory only: nothing reaches the agent or the transcript, and closing Koko forgets them.
import { useSyncExternalStore } from 'react'
import type { ThreadAsideAnswer } from '../../../../packages/koko-client/src/types.ts'
import { forgetAsideSpoken, resetAsideSpoken } from './asideSpoken.ts'

export type Aside =
  | { id: string; threadId: string; question: string; state: 'asking' }
  | { id: string; threadId: string; question: string; state: 'answered'; answer: string; running: boolean }
  | { id: string; threadId: string; question: string; state: 'failed'; error: unknown }

/** Cards a thread keeps; the oldest goes first. */
export const MAX_ASIDES = 3

let asides: readonly Aside[] = []
let counter = 0
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** `/btw <question>` as typed: the question (empty for a bare `/btw`), or `null` for any other text. A `/btw`
 *  repeated right after the first on the same line counts as one command; later or next-line mentions stay. */
export function parseAside(text: string): string | null {
  const match = /^\/btw(?:[^\S\n]+\/btw)*(?:\s+([\s\S]*))?$/.exec(text.trim())
  return match ? (match[1] ?? '').trim() : null
}

export const asidesOf = (threadId: string) => asides.filter(aside => aside.threadId === threadId)

const EMPTY: readonly Aside[] = []
let cacheKey = ''
let cache: readonly Aside[] = EMPTY
const snapshot = (threadId: string) => () => {
  const mine = asidesOf(threadId)
  const key = threadId + '\u0000' + mine.map(aside => aside.id + aside.state).join()
  if (key !== cacheKey) { cacheKey = key; cache = mine.length ? mine : EMPTY }
  return cache
}

/** A thread's cards, oldest first. */
export function useAsides(threadId: string): readonly Aside[] {
  return useSyncExternalStore(subscribe, snapshot(threadId))
}

function replace(id: string, next: (aside: Aside) => Aside) {
  if (!asides.some(aside => aside.id === id)) return
  asides = asides.map(aside => (aside.id === id ? next(aside) : aside))
  emit()
}

/** Ask a side question; `call` is `threads.aside` on the thread's machine. Resolves once the card settles. */
export async function askAside(threadId: string, question: string, call: (question: string) => Promise<ThreadAsideAnswer>): Promise<void> {
  const id = `aside-${++counter}`
  const mine = asidesOf(threadId)
  const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_ASIDES + 1)).map(aside => aside.id))
  asides = [...asides.filter(aside => !drop.has(aside.id)), { id, threadId, question, state: 'asking' }]
  for (const dropped of drop) forgetAsideSpoken(dropped)
  emit()
  try {
    const result = await call(question)
    replace(id, aside => ({ id, threadId, question: aside.question, state: 'answered', answer: result.answer, running: result.running }))
  } catch (error) {
    replace(id, aside => ({ id, threadId, question: aside.question, state: 'failed', error }))
  }
}

/** Close one card. An answer still on its way is dropped when it lands. */
export function dismissAside(id: string) {
  if (!asides.some(aside => aside.id === id)) return
  asides = asides.filter(aside => aside.id !== id)
  forgetAsideSpoken(id)
  emit()
}

/** Tests only: start from no cards. */
export function resetAsides() {
  asides = []
  resetAsideSpoken()
  emit()
}
