// What a screen reader hears from the Migrate to project picker
// (`Migrate.tsx`). Project rows swap under the search field as the query
// changes, and none of that reaches a reader on its own: the empty line is
// plain text and the count is only rows on screen. Browsing with no query
// stays silent, since the project rows themselves are the announcement then.
export function migrateSpoken(state: { query: string; results: number; emptyText: string }): string {
  if (!state.query.trim()) return ''
  if (!state.results) return state.emptyText
  return `${state.results} ${state.results === 1 ? 'project' : 'projects'}.`
}
