/** What the tasks search announcer says. Browsing stays silent; a query names its count. */
export function tasksSpoken({ query, count, loaded, emptyText }: { query: string; count: number; loaded: boolean; emptyText: string }): string {
  const q = query.trim()
  if (!q || !loaded) return ''
  if (!count) return emptyText
  return count === 1 ? `1 task matches “${q}”.` : `${count} tasks match “${q}”.`
}
