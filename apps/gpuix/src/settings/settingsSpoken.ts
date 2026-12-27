// What a screen reader hears from Settings search (`SettingsScreen.tsx`).
// The result list swaps under the search field as the query changes, and
// none of that reaches a reader on its own: the empty line is plain text
// and the count is only rows on screen. Browsing with no query stays
// silent, since the category rows themselves are the announcement then.
export function settingsSpoken(state: { query: string; results: number; emptyText: string }): string {
  if (!state.query.trim()) return ''
  if (!state.results) return state.emptyText
  return `${state.results} ${state.results === 1 ? 'result' : 'results'}.`
}
