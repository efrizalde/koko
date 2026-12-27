// What the Changes file filter says out loud. Browsing stays silent; a filter speaks how many
// loaded files match, and while more pages can still arrive it says so instead of claiming a
// total the list has not loaded yet.

export function changesSpoken({ query, matches, loaded, done, emptyText }: {
  query: string
  matches: number
  loaded: boolean
  done: boolean
  emptyText: string
}): string {
  const q = query.trim()
  if (!q || !loaded) return ''
  if (!matches) return done ? emptyText : `No loaded files match “${q}”. More may be available.`
  const count = matches === 1 ? `1 file matches “${q}”.` : `${matches} files match “${q}”.`
  return done ? count : `${count} More may be available.`
}
