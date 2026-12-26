// What a screen reader hears from the linked pull requests and issues
// search (`LinkedItems.tsx`). Filtering swaps the rows under the search
// field, and the count and empty line are plain text, so neither reaches
// a reader on its own. Browsing with no query stays silent, since the
// rows themselves are the announcement then. Loading and failure stay
// silent here too: the loading rows carry a status role and the problem
// state carries an alert, so each speaks once through its own surface.
export function linkedItemsSpoken(state: {
  query: string
  noun: string
  results: number
  loaded: boolean
  failed: boolean
  more: boolean
  emptyText: string
}): string {
  if (!state.query.trim() || !state.loaded || state.failed) return ''
  if (!state.results) return state.emptyText
  const singular = state.noun === 'issues' ? 'issue' : 'pull request'
  const count = `${state.results} ${state.results === 1 ? singular : state.noun}.`
  return state.more ? `${count} More available.` : count
}
