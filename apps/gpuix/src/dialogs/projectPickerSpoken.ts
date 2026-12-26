// What a screen reader hears as the Add project folder picker moves (#37).
// The listing swaps silently today: a Working row, then new rows, with the
// folder only in the path field. Loading stays silent here because the
// Working row carries its own status label, even over a stale listing.
// The settled line names the subfolder count and the folder, and a failure
// stays silent here because the problem line announces itself as an alert.

export const PROJECT_PICKER_EMPTY = 'No subfolders. Add this folder as a project, or enter another path.'
export const PROJECT_PICKER_TRUNCATED = 'Showing the first 1,000 folders. Enter a path to open another folder.'

export function projectPickerSpoken(input: {
  busy: boolean
  failed: boolean
  listing: { path: string; count: number; hasMore: boolean } | null
}): string {
  if (input.busy || input.failed || !input.listing) return ''
  const { path, count, hasMore } = input.listing
  const line = count === 0
    ? PROJECT_PICKER_EMPTY
    : `${count} ${count === 1 ? 'subfolder' : 'subfolders'} in ${path}.`
  return hasMore ? `${line} ${PROJECT_PICKER_TRUNCATED}` : line
}
