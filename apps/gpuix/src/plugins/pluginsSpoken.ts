// What a screen reader hears when the Plugins list changes under the search
// field or the All, Different, Missing filter. Browsing the full list stays
// silent, the rows themselves are the announcement. A narrowed list speaks
// its count, how many of them are showing while Show more remains, and the
// visible empty line word for word.
export function pluginsSpoken(input: {
  query: string
  filter: 'all' | 'different' | 'missing'
  count: number
  shown: number
  emptyText: string
}): string {
  if (input.query.trim() === '' && input.filter === 'all') return ''
  if (input.count === 0) return input.emptyText
  const total = `${input.count} ${input.count === 1 ? 'plugin' : 'plugins'}.`
  return input.shown < input.count ? `${total} Showing ${input.shown}.` : total
}
