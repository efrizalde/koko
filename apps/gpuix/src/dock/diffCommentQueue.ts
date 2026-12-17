// The per-thread queue of diff line comments (#105), local to the client
// until sent to the composer. Anchoring and serialization live in
// `diffComments.ts`; this is only the shared store the diff surfaces and
// the queue bar read.
import { useSyncExternalStore } from 'react'
import { MAX_DIFF_COMMENTS, reanchorComment, type DiffComment } from './diffComments.ts'

const queues = new Map<string, DiffComment[]>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const EMPTY: DiffComment[] = []

function subscribeDiffComments(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function diffCommentsFor(threadId: string): DiffComment[] {
  return queues.get(threadId) ?? EMPTY
}

export function useDiffComments(threadId: string): DiffComment[] {
  return useSyncExternalStore(
    subscribeDiffComments,
    () => diffCommentsFor(threadId),
  )
}

function setQueue(threadId: string, next: DiffComment[]) {
  if (next.length) queues.set(threadId, next)
  else queues.delete(threadId)
  emit()
}

/** Queue a comment; false when the queue is full and nothing was added. */
export function queueDiffComment(threadId: string, comment: DiffComment): boolean {
  const queue = diffCommentsFor(threadId)
  if (queue.length >= MAX_DIFF_COMMENTS) return false
  setQueue(threadId, [...queue, comment])
  return true
}

export function updateDiffComment(threadId: string, id: string, patch: Partial<DiffComment>) {
  setQueue(threadId, diffCommentsFor(threadId).map((comment) => (comment.id === id ? { ...comment, ...patch, id } : comment)))
}

export function removeDiffComment(threadId: string, id: string) {
  setQueue(threadId, diffCommentsFor(threadId).filter((comment) => comment.id !== id))
}

export function clearDiffComments(threadId: string) {
  setQueue(threadId, [])
}

/**
 * Revalidate one file's comments from one source against its refreshed
 * patch. Comments anchored in another source keep their state: a turn's
 * historical patch must not un-stale a comment the workspace moved past.
 */
export function revalidateDiffComments(threadId: string, path: string, source: string, patch: string) {
  const queue = diffCommentsFor(threadId)
  let changed = false
  const next = queue.map((comment) => {
    if (comment.path !== path || comment.source !== source) return comment
    const reanchored = reanchorComment(comment, patch)
    if (reanchored !== comment) changed = true
    return reanchored
  })
  if (changed) setQueue(threadId, next)
}

/** Mark a source's comments stale (its turn was reverted). */
export function staleDiffComments(threadId: string, source: string) {
  const queue = diffCommentsFor(threadId)
  if (!queue.some((comment) => comment.source === source && !comment.stale)) return
  setQueue(threadId, queue.map((comment) => (comment.source === source ? { ...comment, stale: true } : comment)))
}
