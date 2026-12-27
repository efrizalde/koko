export function selectSpoken(query: string, matches: number): string {
  const q = query.trim()
  if (!q) return ''
  if (!matches) return `No options match “${q}”.`
  return matches === 1 ? `1 option matches “${q}”.` : `${matches} options match “${q}”.`
}
