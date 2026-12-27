/** Spoken find-or-create branch results in the environment panel. Browsing stays silent. */
export function branchChoicesSpoken(input: { query: string; matches: number; loaded: boolean; failed: boolean; canCreate: boolean }): string {
  const query = input.query.trim()
  if (!query || input.failed) return ''
  if (!input.loaded) return 'Loading branches.'
  const create = input.canCreate ? ` You can create “${query}”.` : ''
  if (input.matches === 0) return `No branches match “${query}”.${create}`
  const count = input.matches === 1 ? `1 branch matches “${query}”.` : `${input.matches} branches match “${query}”.`
  return `${count}${create}`
}
