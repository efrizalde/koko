// What a screen reader hears when the Tools lists change under the server
// search field. Browsing with no query stays silent, the rows themselves are
// the announcement. A query speaks the saved and found counts, a hidden
// server that needs attention, and the visible empty line word for word.
export function toolsSpoken(input: {
  query: string
  servers: number
  found: number
  hiddenAttention: number
  loading: boolean
  failed: boolean
  emptyText: string
}): string {
  if (input.query.trim() === '') return ''
  if (input.loading) return 'Searching servers.'
  if (input.failed) return ''
  const hidden = input.hiddenAttention > 0
    ? ` ${input.hiddenAttention} hidden ${input.hiddenAttention === 1 ? 'server needs' : 'servers need'} attention.`
    : ''
  const total = input.servers + input.found
  if (total === 0) return `${input.emptyText}${hidden}`
  if (input.servers > 0 && input.found > 0) {
    return `${total} servers: ${input.servers} saved, ${input.found} found in your agents’ settings.${hidden}`
  }
  if (input.found > 0) {
    return `${input.found} ${input.found === 1 ? 'server' : 'servers'} found in your agents’ settings.${hidden}`
  }
  return `${input.servers} ${input.servers === 1 ? 'server' : 'servers'}.${hidden}`
}
