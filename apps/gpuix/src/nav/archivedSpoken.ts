// What a screen reader hears from the Archived dialog (`Archived.tsx`).
// Searching or filtering swaps the list under the controls, and none of
// that reaches a reader on its own: the count and the empty line are plain
// text. Browsing the plain archive list stays silent, since the rows
// themselves are the announcement then. A failed search needs no line
// here, the problem state already carries role="alert".
export function archivedSpoken(state: {
  narrowed: boolean
  searching: boolean
  failed: boolean
  results: number | null
  moreAvailable: boolean
  emptyText: string
}): string {
  if (!state.narrowed || state.failed) return ''
  if (state.searching || state.results === null) return 'Searching archived threads.'
  if (!state.results) return state.emptyText
  const count = `${state.results} ${state.results === 1 ? 'result' : 'results'}.`
  return state.moreAvailable ? `${count} More available.` : count
}
