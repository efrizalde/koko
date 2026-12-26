// What a screen reader hears when the model list changes under its search
// field. Browsing with no query stays silent, the rows themselves are the
// announcement. A query speaks its count, the result cap, or the visible
// empty line word for word.
export function modelPickerSpoken(input: {
  query: string
  favorites: boolean
  loading: boolean
  count: number
  total: number
  shown: number
  custom: boolean
  emptyText: string
}): string {
  if (input.query.trim() === '') return ''
  if (input.loading) return 'Loading models.'
  if (input.count === 0 && !input.custom) return input.emptyText
  const noun = input.favorites ? 'favorite' : 'model'
  const count = input.count === 1 ? `1 ${noun}.` : `${input.count} ${noun}s.`
  const capped = !input.favorites && input.shown < input.total
    ? `Showing ${input.shown} of ${input.total}. Add a word to narrow the list.`
    : count
  return input.custom ? `${capped} Custom model ID available.` : capped
}
