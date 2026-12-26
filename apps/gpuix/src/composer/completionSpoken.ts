// Spoken completion results (#37): browsing a bare trigger stays silent, a typed query speaks
// the rows showing (lists cap per kind, so never a total), and no matches speaks the visible
// empty line. While more rows can still land the searching line stands in for a partial count;
// with no rows yet the Working row already speaks its loading label, so this stays silent.
export function completionSpoken(query: string, count: number, empty: string, loading: boolean, noun = 'suggestions'): string {
  const q = query.trim()
  if (!q) return ''
  if (loading) return count ? `Searching ${noun}.` : ''
  if (!count) return `${empty}.`
  return count === 1 ? `1 ${noun.replace(/s$/, '')} showing for “${q}”.` : `${count} ${noun} showing for “${q}”.`
}
