// What a screen reader hears as the in-app folder browser moves (#37).
// The listing swaps silently today: a spinner, then new rows, with the
// path only in the list label. The first load stays silent here because
// the spinner carries its own status label. Loading stands in for the
// stale listing while the next folder loads, where no spinner shows.
// The settled line names the count and the folder, and a failure stays
// silent here because the problem line announces itself as an alert.

export const FOLDERS_BROWSER_EMPTY = 'No folders here.'
export const FOLDERS_BROWSER_TRUNCATED = 'Showing the first 1,000 folders. Type a path to go further.'

export function foldersBrowserSpoken(input: {
  loading: boolean
  failed: boolean
  listing: { path: string; count: number; hasMore: boolean } | null
}): string {
  if (input.failed || !input.listing) return ''
  if (input.loading) return 'Loading folders.'
  const { path, count, hasMore } = input.listing
  const line = count === 0
    ? `${FOLDERS_BROWSER_EMPTY} In ${path}.`
    : `${count} ${count === 1 ? 'folder' : 'folders'} in ${path}.`
  return hasMore ? `${line} ${FOLDERS_BROWSER_TRUNCATED}` : line
}
