// A thread row's rename opener, by thread: after re-clicking the open thread
// focus sits in the composer (#771), so the window's F2 reaches the row
// through here instead of the row's own key handler. A row that is not
// mounted (windowed out of the list) registers nothing and F2 does nothing.
const openers = new Map<string, () => boolean>()

export function registerThreadRename(threadId: string, open: () => boolean): () => void {
  openers.set(threadId, open)
  return () => { if (openers.get(threadId) === open) openers.delete(threadId) }
}

export function renameThreadRow(threadId: string): boolean {
  const open = openers.get(threadId)
  return open ? open() : false
}
