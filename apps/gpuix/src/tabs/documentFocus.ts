// The active document tab's focus, per leaf: re-opening the thread whose
// group shows a document returns focus to that document (`DocumentHost` in
// `Body.tsx` registers), never to the hidden chat's composer under it.
const focusers = new Map<string, () => void>()

export function registerDocumentFocus(leafId: string, focus: () => void): () => void {
  focusers.set(leafId, focus)
  return () => { if (focusers.get(leafId) === focus) focusers.delete(leafId) }
}

export function focusDocument(leafId: string): boolean {
  const focus = focusers.get(leafId)
  if (!focus) return false
  focus()
  return true
}
