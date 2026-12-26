// What a screen reader hears from the Notes gallery (`NotesPage.tsx`).
// Searching or filtering swaps the cards under the controls, and none of
// that reaches a reader on its own: the match count and the empty line are
// plain text. Browsing the whole gallery stays silent, since the cards
// themselves are the announcement then, and loading stays silent here
// because the Working row already names it.
export function notesSpoken(state: {
  narrowed: boolean
  loaded: boolean
  results: number
  query: string
  emptyText: string
}): string {
  if (!state.loaded || !state.narrowed) return ''
  if (!state.results) return state.emptyText
  if (state.query) return `${state.results} ${state.results === 1 ? 'note matches' : 'notes match'} “${state.query}”.`
  return `${state.results} ${state.results === 1 ? 'note' : 'notes'}.`
}
