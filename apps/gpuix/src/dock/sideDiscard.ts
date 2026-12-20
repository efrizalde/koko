// Discarding a side chat (#51) archives it, so it leaves the side chats
// list and can come back from Archived or the Undo toast. The pane closes
// only once the archive landed: a refused archive (new activity the reader
// has not seen) keeps the conversation open instead of burying it.
export async function discardSideChat(archive: () => Promise<boolean>, close: () => void): Promise<boolean> {
  if (!await archive()) return false
  close()
  return true
}
