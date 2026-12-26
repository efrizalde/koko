// What a screen reader hears when the Integrations list changes under its
// search field. Browsing with no query stays silent, the rows themselves are
// the announcement. A query speaks its count, and an empty result speaks the
// visible empty title and body word for word. A failed load with no rows
// stays silent here, the problem line already announces the failure.
export function integrationsSpoken(input: {
  query: string
  noun: string
  loading: boolean
  failed?: boolean
  count: number
  shown: number
  emptyText: string
}): string {
  if (input.query.trim() === '') return ''
  if (input.loading) return `Searching ${input.noun}s.`
  if (input.count === 0) return input.failed ? '' : input.emptyText
  const count = input.count === 1 ? `1 ${input.noun}.` : `${input.count} ${input.noun}s.`
  return input.shown < input.count ? `${count} Showing ${input.shown}.` : count
}
