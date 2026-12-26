// What a screen reader hears while the archived thread bar works
// (`ArchivedBar.tsx`). Unarchive only swapped the button to a busy
// spinner, so bringing the thread back speaks here with the title
// pinned at press. Failure already speaks once through the toast
// announcer and success swaps the bar for the composer, so this
// stays quiet idle and after the result to avoid saying either twice.
//
// In-flight restores live in this shared store, keyed by thread and
// machine, not in the bar. The bar unmounts when the shown thread is
// not archived, and the same thread can show in two panes, so local
// state would lose a pending restore and allow a duplicate press.
// Busy and spoken state only match the thread on screen, and another
// archived thread stays usable while a restore runs elsewhere.
export function archivedBarRestoreKey(threadId: string, machineId?: string): string {
  return `${machineId ?? ''}\0${threadId}`
}

export function archivedBarSpoken(restoring: ReadonlyMap<string, string>, key: string): string {
  const title = restoring.get(key)
  return title ? `Bringing ${title} back.` : ''
}

let restoring: ReadonlyMap<string, string> = new Map()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const archivedBarRestoring = (): ReadonlyMap<string, string> => restoring
export function subscribeArchivedBarRestoring(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Synchronous check and add, so a repeat press before rerender cannot duplicate a restore. */
export function beginArchivedBarRestore(key: string, title: string): boolean {
  if (restoring.has(key)) return false
  restoring = new Map(restoring).set(key, title)
  notify()
  return true
}

export function endArchivedBarRestore(key: string): void {
  if (!restoring.has(key)) return
  const next = new Map(restoring)
  next.delete(key)
  restoring = next
  notify()
}
