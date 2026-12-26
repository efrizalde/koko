// What a screen reader hears from the Save to note picker (`Overlays.tsx`).
// The note rows swap under the search field as the query changes, and none
// of that reaches a reader on its own: the count is only rows on screen,
// and a query with no matches leaves just the New note row, with no empty
// line at all. Browsing with no query stays silent, since the rows
// themselves are the announcement then. The list shows at most 50 notes,
// so a longer match set says how many are showing instead of claiming
// the shown rows are every match.
export function saveNoteSpoken(state: { query: string; matches: number; showing: number }): string {
  const query = state.query.trim()
  if (!query) return ''
  if (!state.matches) return `No notes match “${query}”. New note is available.`
  const noun = state.matches === 1 ? 'note matches' : 'notes match'
  if (state.showing < state.matches) return `Showing ${state.showing} of ${state.matches} notes matching “${query}”.`
  return `${state.matches} ${noun} “${query}”.`
}
