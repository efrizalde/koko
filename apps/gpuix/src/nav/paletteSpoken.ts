// What a screen reader hears from the search palette (`Palette.tsx`). The
// result list swaps under the search field as the query, tab, or machine
// filter changes, and none of that reaches a reader on its own: the empty
// line is plain text and the count is only rows on screen. Browsing with no
// query stays silent, since the rows themselves are the announcement then.
export function paletteSpoken(state: { query: string; results: number; loadingArchived: boolean; emptyText: string }): string {
  if (state.loadingArchived) return state.query.trim() ? 'Searching messages.' : 'Loading archived threads.'
  if (!state.results) return state.emptyText
  if (!state.query.trim()) return ''
  return `${state.results} ${state.results === 1 ? 'result' : 'results'}.`
}
