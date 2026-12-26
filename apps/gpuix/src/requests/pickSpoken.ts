// Spoken results for the file or folder pick filter. Browsing stays silent, a query speaks searching until its
// own results land, then the count. Folder filtering is local, so its count is the rows showing, expanded
// ancestors included. The empty line is shared with the visible label so the two cannot drift.

export const PICK_SEARCH_LIMIT = 60

export function pickSpoken({ folder, query, count, searching, failed, ready, emptyText }: {
  folder: boolean
  query: string
  count: number
  searching: boolean
  failed: boolean
  ready: boolean
  emptyText: string
}): string {
  const term = query.trim()
  if (!term || !ready || failed) return ''
  if (searching) return folder ? 'Searching folders.' : 'Searching files.'
  if (count === 0) return emptyText
  if (folder) return count === 1 ? '1 folder showing.' : `${count} folders showing.`
  if (count >= PICK_SEARCH_LIMIT) return `Showing ${count} files matching “${term}”. More may be available.`
  return count === 1 ? `1 file matches “${term}”.` : `${count} files match “${term}”.`
}
