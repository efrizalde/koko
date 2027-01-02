// The per-thread queue of diff line comments (#105), local to the client
// until sent to the composer. Anchoring and serialization live in
// `diffComments.ts`; this is only the shared store the diff surfaces and
// the queue bar read. The queue is kept in the saved UI state
// (`shell/persist.ts`, like composer drafts) so queued comments survive a
// restart; they still go nowhere until the user sends them to the composer.
import { useSyncExternalStore } from 'react'
import { load as loadPreference, save as savePreference } from '../shell/persist.ts'
import {
  MAX_DIFF_COMMENT_THREADS,
  MAX_DIFF_COMMENTS,
  parseStoredDiffComments,
  reanchorComment,
  renamedCommentPath,
  staleAgainstThreadPatch,
  type DiffComment,
} from './diffComments.ts'

const EMPTY: DiffComment[] = []

export function createDiffCommentQueue(
  load: () => unknown,
  save: (queues: Record<string, DiffComment[]> | undefined) => void,
) {
  const queues = new Map<string, DiffComment[]>(Object.entries(parseStoredDiffComments(load())))
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((listener) => listener())
  const commentsFor = (threadId: string): DiffComment[] => queues.get(threadId) ?? EMPTY

  function setQueue(threadId: string, next: DiffComment[]) {
    // Delete first so the thread moves to the newest end of the saved order.
    queues.delete(threadId)
    if (next.length) queues.set(threadId, next)
    // The cap bounds the live queues too, not only the saved copy: a thread
    // past it must not keep showing comments a restart would silently drop.
    while (queues.size > MAX_DIFF_COMMENT_THREADS) queues.delete(queues.keys().next().value!)
    save(queues.size ? Object.fromEntries(queues) : undefined)
    emit()
  }

  return {
    commentsFor,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Queue a comment; false when the queue is full and nothing was added. */
    queue(threadId: string, comment: DiffComment): boolean {
      const queue = commentsFor(threadId)
      if (queue.length >= MAX_DIFF_COMMENTS) return false
      setQueue(threadId, [...queue, comment])
      return true
    },
    update(threadId: string, id: string, patch: Partial<DiffComment>) {
      setQueue(threadId, commentsFor(threadId).map((comment) => (comment.id === id ? { ...comment, ...patch, id } : comment)))
    },
    remove(threadId: string, id: string) {
      setQueue(threadId, commentsFor(threadId).filter((comment) => comment.id !== id))
    },
    clear(threadId: string) {
      setQueue(threadId, [])
    },
    /**
     * Revalidate one file's comments from one source against its refreshed
     * patch. Comments anchored in another source keep their state: a turn's
     * historical patch must not un-stale a comment the workspace moved past.
     */
    revalidate(threadId: string, path: string, source: string, patch: string) {
      const queue = commentsFor(threadId)
      let changed = false
      const next = queue.map((comment) => {
        // A renamed file revalidates under its new path, so its comments
        // follow the rename instead of stranding on the old path.
        if (comment.source !== source) return comment
        if (comment.path !== path && renamedCommentPath(comment.path, patch) !== path) return comment
        const reanchored = reanchorComment(comment, patch)
        if (reanchored !== comment) changed = true
        return reanchored
      })
      if (changed) setQueue(threadId, next)
    },
    /**
     * Recheck one file's historical comments (anchored in a turn or commit)
     * against the cumulative thread patch, so a later turn that changed
     * their quoted lines marks them stale. Same-source comments revalidate
     * through `revalidate` instead and are left alone here.
     */
    recheckAgainstThread(threadId: string, path: string, patch: string) {
      const queue = commentsFor(threadId)
      let changed = false
      const next = queue.map((comment) => {
        // A renamed file rechecks under its new path, like revalidate.
        if (comment.path !== path && renamedCommentPath(comment.path, patch) !== path) return comment
        if (!comment.source.startsWith('turn:') && !comment.source.startsWith('commit:')) return comment
        const rechecked = staleAgainstThreadPatch(comment, patch)
        if (rechecked !== comment) changed = true
        return rechecked
      })
      if (changed) setQueue(threadId, next)
    },
    /** Mark a source's comments stale (its turn was reverted). */
    stale(threadId: string, source: string) {
      const queue = commentsFor(threadId)
      if (!queue.some((comment) => comment.source === source && !comment.stale)) return
      setQueue(threadId, queue.map((comment) => (comment.source === source ? { ...comment, stale: true } : comment)))
    },
  }
}

const store = createDiffCommentQueue(
  () => loadPreference('koko.diff.comments', undefined),
  (queues) => savePreference('koko.diff.comments', queues),
)

export function diffCommentsFor(threadId: string): DiffComment[] {
  return store.commentsFor(threadId)
}

export function useDiffComments(threadId: string): DiffComment[] {
  return useSyncExternalStore(
    store.subscribe,
    () => store.commentsFor(threadId),
  )
}

/** Queue a comment; false when the queue is full and nothing was added. */
export function queueDiffComment(threadId: string, comment: DiffComment): boolean {
  return store.queue(threadId, comment)
}

export function updateDiffComment(threadId: string, id: string, patch: Partial<DiffComment>) {
  store.update(threadId, id, patch)
}

export function removeDiffComment(threadId: string, id: string) {
  store.remove(threadId, id)
}

export function clearDiffComments(threadId: string) {
  store.clear(threadId)
}

export function revalidateDiffComments(threadId: string, path: string, source: string, patch: string) {
  store.revalidate(threadId, path, source, patch)
}

/** Recheck a file's turn and commit comments against the cumulative thread patch. */
export function recheckDiffCommentsAgainstThread(threadId: string, path: string, patch: string) {
  store.recheckAgainstThread(threadId, path, patch)
}

/** Mark a source's comments stale (its turn was reverted). */
export function staleDiffComments(threadId: string, source: string) {
  store.stale(threadId, source)
}
