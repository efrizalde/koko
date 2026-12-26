// Spoken results for the editor slash menu (#37): a bare "/" stays silent, a
// typed query speaks how many blocks match, and no matches speaks the visible
// empty line word for word. Filtering is synchronous, so no stale count.
export function slashSpoken({ query, count, emptyText }: { query: string; count: number; emptyText: string }): string {
  const trimmed = query.trim()
  if (!trimmed) return ''
  if (!count) return emptyText
  return `${count} ${count === 1 ? 'block matches' : 'blocks match'} “${trimmed}”.`
}
