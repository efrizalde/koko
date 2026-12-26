// What a screen reader hears from Explorer file name search (`Explorer.tsx`).
// Text search already speaks through `contentSearchStatus.ts`; the Files
// mode swapped the tree rows under the search field in silence. The settled
// query names which search the rows on screen belong to, so the debounce
// and the daemon round trip speak one searching line instead of putting
// the previous count under the new query.
export const FILE_SEARCH_LIMIT = 80

export function fileSearchSpoken(state: { query: string; settledQuery: string; count: number | null; failed: boolean }): string {
  const query = state.query.trim()
  if (!query || state.failed) return ''
  if (state.count === null || state.settledQuery !== query) return 'Searching files.'
  if (!state.count) return `No files match “${query}”.`
  if (state.count >= FILE_SEARCH_LIMIT) return `Showing ${state.count} files matching “${query}”. More may be available.`
  return state.count === 1 ? `1 file matches “${query}”.` : `${state.count} files match “${query}”.`
}
