// What a screen reader hears from the pull requests page search
// (`PullRequestsPage.tsx`). Filtering swaps the rows under the search
// field, and the count and empty line are plain text, so neither reaches
// a reader on its own. Browsing with no query stays silent, since the
// rows themselves are the announcement then. Loading and failure stay
// silent here too: the loading rows carry a status role and the problem
// state carries an alert, so each speaks once through its own surface.
export function pullsSpoken(state: {
  query: string
  searching: boolean
  results: number
  loaded: boolean
  failed: boolean
  capped: boolean
  emptyText: string
}): string {
  if (!state.query.trim() || !state.loaded || state.failed) return ''
  if (state.searching) return 'Searching pull requests.'
  if (!state.results) return state.emptyText
  const count = `${state.results} pull request${state.results === 1 ? '' : 's'}.`
  return state.capped ? `${count} More may be available.` : count
}
