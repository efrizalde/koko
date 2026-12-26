// What a screen reader hears while the archived thread bar works
// (`ArchivedBar.tsx`). Unarchive only swapped the button to a busy
// spinner, so bringing the thread back speaks here with the title
// pinned at press. The button spinner is decorative on this surface,
// so this announcer is the one busy source. Failure already speaks
// once through the toast announcer and success swaps the bar for the
// composer, so this stays quiet idle and after the result to avoid
// saying either twice.
//
// In-flight restores live in this shared store, keyed by thread and
// machine, not in the bar. The bar unmounts when the shown thread is
// not archived, and the same thread can show in two panes, so local
// state would lose a pending restore and allow a duplicate press.
// Busy matches every pane showing that thread, but only the pane
// that started the restore speaks, once at press. ThreadPage keys
// the bar by thread and machine, so archived A to B and back remounts
// it with a new origin instead of reusing the announcer and speaking
// again. A remounted or second pane stays busy and quiet. Another
// archived thread stays usable while a restore runs elsewhere.
export interface ArchivedBarRestore {
  title: string
  originId: string
}

export function archivedBarRestoreKey(threadId: string, machineId?: string): string {
  return `${machineId ?? ''}\0${threadId}`
}

/** React key for the bar instance. A shown identity change remounts it. */
export const archivedBarInstanceKey = archivedBarRestoreKey

export function archivedBarSpoken(restoring: ReadonlyMap<string, ArchivedBarRestore>, key: string, originId: string): string {
  const restore = restoring.get(key)
  return restore?.originId === originId ? `Bringing ${restore.title} back.` : ''
}

let restoring: ReadonlyMap<string, ArchivedBarRestore> = new Map()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const archivedBarRestoring = (): ReadonlyMap<string, ArchivedBarRestore> => restoring
export function subscribeArchivedBarRestoring(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Synchronous check and add, so a repeat press before rerender cannot duplicate a restore. */
export function beginArchivedBarRestore(key: string, title: string, originId: string): boolean {
  if (restoring.has(key)) return false
  restoring = new Map(restoring).set(key, { title, originId })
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
