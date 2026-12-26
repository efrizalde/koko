// What a screen reader hears from the agents-you-can-add search
// (`AcpAgents.tsx`). Browsing the popular grid or the full list stays
// silent: the rows themselves are the announcement. A query speaks its
// result count, and no results speaks the visible empty line word for
// word. While the registry loads, the Working row already announces
// itself, and a failed load speaks through the problem alert, so this
// line stays silent until there is a count to name.
export function agentsSpoken(state: { query: string; count: number; emptyText: string; ready: boolean }): string {
  if (!state.query.trim() || !state.ready) return ''
  if (!state.count) return state.emptyText
  return `${state.count} ${state.count === 1 ? 'result' : 'results'}.`
}
