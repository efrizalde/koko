// "Open diff" from a chat file link (#385): the menu checks the thread diff, then leaves a one-shot
// request here and opens the Changes tab; that tab's DiffPane takes the request, folds every other
// file, expands the named one and scrolls to it. Transient on purpose: a repeat click re-asks, and
// nothing about the focus is persisted with the tab.
import { useSyncExternalStore } from 'react'

export interface DiffFocusRequest { threadId: string; path: string; nonce: number }

let pending: DiffFocusRequest | null = null
let nonce = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

export function requestDiffFocus(threadId: string, path: string) {
  pending = { threadId, path, nonce: ++nonce }
  emit()
}

/** The pending request, for the one DiffPane that accepts it (`acceptDiffFocus`). */
export function useDiffFocusRequest(): DiffFocusRequest | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => pending,
  )
}

/** Clear `request` once applied (or given up on); a newer request is never cleared by an older one. */
export function clearDiffFocus(request: DiffFocusRequest) {
  if (pending?.nonce !== request.nonce) return
  pending = null
  emit()
}

/** One spelling for comparison: forward slashes, no `.` or empty segments. */
export function normalizeDiffPath(path: string): string {
  return path.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.').join('/')
}

/**
 * The changed file `path` names in a thread diff, or null when it has no diff there. A renamed
 * file matches by its old path too: a reply written before the rename still links the old name.
 */
export function changedFileFor<T extends { path: string; old_path?: string | null }>(files: readonly T[], path: string): T | null {
  const wanted = normalizeDiffPath(path)
  if (!wanted) return null
  return files.find((file) => normalizeDiffPath(file.path) === wanted)
    ?? files.find((file) => file.old_path != null && normalizeDiffPath(file.old_path) === wanted)
    ?? null
}

/** Open state for a focused diff: the named file expanded, every other file folded. */
export function focusedOpenFiles(files: readonly { path: string }[], focusPath: string): Map<string, boolean> {
  return new Map(files.map((file) => [file.path, file.path === focusPath]))
}
