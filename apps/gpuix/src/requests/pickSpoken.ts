// What a screen reader hears from the file or folder pick card (`Pick.tsx`).
// Typing in the filter swaps the tree rows under the field, and none of
// that reaches a reader on its own. Browsing with no filter stays silent,
// since the rows themselves are the announcement then. A file search runs
// through a debounce and a daemon round trip, so it speaks searching
// until its own results land, never the previous count under a new query.
// The file search asks for at most `PICK_FILE_LIMIT` files, so a full
// page says more may be available instead of claiming a total.
export const PICK_FILE_LIMIT = 60

export function pickSpoken(state: { folder: boolean; query: string; pending: boolean; loading: boolean; matches: number; emptyText: string }): string {
  const query = state.query.trim()
  if (!query || state.loading) return ''
  if (state.pending) return state.folder ? 'Searching folders.' : 'Searching files.'
  if (!state.matches) return state.emptyText
  if (!state.folder && state.matches >= PICK_FILE_LIMIT) return `Showing ${state.matches} files matching “${query}”. More may be available.`
  const noun = state.folder ? (state.matches === 1 ? 'folder matches' : 'folders match') : state.matches === 1 ? 'file matches' : 'files match'
  return `${state.matches} ${noun} “${query}”.`
}
