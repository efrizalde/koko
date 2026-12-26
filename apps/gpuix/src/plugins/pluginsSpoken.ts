// What a screen reader hears when the Plugins list changes under the search
// field or the All, Different, Missing filter. Browsing the first page stays
// silent, the rows themselves are the announcement. A narrowed list, or
// browsing expanded past the first page with Show more, speaks its count and
// how many of them are showing. No matches speaks the visible empty line
// word for word.
export function pluginsSpoken(input: {
  query: string
  filter: 'all' | 'different' | 'missing'
  count: number
  shown: number
  expanded: boolean
  emptyText: string
}): string {
  if (input.query.trim() === '' && input.filter === 'all' && !input.expanded) return ''
  if (input.count === 0) return input.emptyText
  const total = `${input.count} ${input.count === 1 ? 'plugin' : 'plugins'}.`
  return input.shown < input.count ? `${total} Showing ${input.shown}.` : total
}
