// Discarding a side chat (#51) archives it, so it leaves the side chats
// list and can come back from Archived or the Undo toast. The pane closes
// only once the archive landed: a refused archive (new activity the reader
// has not seen) keeps the conversation open instead of burying it.
export async function discardSideChat(archive: () => Promise<boolean>, close: () => void): Promise<boolean> {
  if (!await archive()) return false
  close()
  return true
}

type BlockMark = { kind: string; sourceThreadId?: string; sourceTurnId?: string }

/**
 * A side chat nobody used yet: its loaded transcript ends at the fork
 * marker, with no block of its own after it. Anything after the marker, a
 * marker from another parent or turn, or a transcript that has not loaded
 * counts as used, so closing can never archive a conversation by guess.
 */
export function isUnusedSideChat(
  snapshot: { loaded: boolean; blocks: readonly BlockMark[] },
  ownerId: string,
  forkTurnId: string | undefined,
): boolean {
  if (!snapshot.loaded || !forkTurnId) return false
  const marker = snapshot.blocks[snapshot.blocks.length - 1]
  return marker?.kind === 'forked' && marker.sourceThreadId === ownerId && marker.sourceTurnId === forkTurnId
}

// The open side pane registers how its tab close should behave while it is
// mounted. Closing the tab of an unused side chat discards it instead of
// leaving an empty chat in the list; a used one closes as a plain tab and
// stays listed. The handler returns true when it took the close over.
type CloseHandler = () => boolean
const closeHandlers = new Map<string, CloseHandler>()
const closeKey = (ownerId: string, targetId: string, machine?: string) => `${machine ?? ''}:${ownerId}:${targetId}`

export function registerSideChatClose(ownerId: string, targetId: string, machine: string | undefined, handler: CloseHandler): () => void {
  const key = closeKey(ownerId, targetId, machine)
  closeHandlers.set(key, handler)
  return () => { if (closeHandlers.get(key) === handler) closeHandlers.delete(key) }
}

export function requestSideChatClose(ownerId: string, targetId: string, machine?: string): boolean {
  return closeHandlers.get(closeKey(ownerId, targetId, machine))?.() ?? false
}
