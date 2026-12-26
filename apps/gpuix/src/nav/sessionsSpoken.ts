// What a screen reader hears from the Resume session picker (`Sessions.tsx`).
// The result list swaps under the search field as the query, agent, or
// project filter changes, and none of that reaches a reader on its own: the
// loading and empty lines are plain text and the count is only rows on
// screen. Browsing the opening list stays silent, since the rows themselves
// are the announcement then.
export function sessionsSpoken(state: {
  query: string
  filtered: boolean
  loading: boolean
  results: number
  page: number
  hasMore: boolean
  errors: number
  emptyText: string
}): string {
  if (state.loading) return state.query.trim() ? 'Searching sessions.' : ''
  if (!state.results) return state.emptyText
  const errors = state.errors ? ` ${state.errors} ${state.errors === 1 ? 'agent' : 'agents'} could not be listed.` : ''
  if (!state.query.trim() && !state.filtered && !state.page) return errors.trim()
  const count = `${state.results} ${state.results === 1 ? 'session' : 'sessions'}${state.hasMore ? ' in this batch' : ''}.`
  return `${state.page ? `Page ${state.page + 1}. ` : ''}${count}${errors}`
}
