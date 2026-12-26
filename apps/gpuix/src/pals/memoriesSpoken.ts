// What a screen reader hears from the saved memories search
// (`SavedMemories.tsx`). The hit rows swap under the search field as the
// query changes, and none of that reaches a reader on its own: the empty
// line is plain text and the count is only rows on screen. Browsing with
// no query stays silent, since the grouped rows themselves are the
// announcement then.
export function memoriesSpoken(state: { query: string; searching: boolean; results: number | null; emptyText: string }): string {
  const query = state.query.trim()
  if (!query) return ''
  if (state.searching || state.results === null) return 'Searching memories.'
  if (!state.results) return state.emptyText
  return state.results === 1 ? `1 memory matches “${query}”.` : `${state.results} memories match “${query}”.`
}
