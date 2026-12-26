/** Spoken branch search results for the composer tray and diff base pickers. Browsing stays silent. */
export function branchSpoken(input: { query: string; matches: number; start: number; shown: number; emptyText: string }): string {
  const query = input.query.trim()
  if (!query) return ''
  if (input.matches === 0) return input.emptyText
  const count = input.matches === 1 ? `1 branch matches “${query}”.` : `${input.matches} branches match “${query}”.`
  return input.shown < input.matches ? `${count} Showing ${input.start + 1} to ${input.start + input.shown}.` : count
}
