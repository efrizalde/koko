// What a screen reader hears from project text search (`Explorer.tsx`).
// Batches stream in, so the spoken line stays "Searching." until the run
// settles. Announcing every batch count would queue stale numbers.
export function contentSearchSpoken(state: { done: boolean; capped: boolean; matches: number; files: number; failed: boolean }): string {
  if (state.failed) return 'Search failed.'
  if (!state.done) return 'Searching.'
  if (state.capped) return `Showing first ${state.matches} matches.`
  if (!state.matches) return 'No matches.'
  return `${state.matches} ${state.matches === 1 ? 'match' : 'matches'} in ${state.files} ${state.files === 1 ? 'file' : 'files'}.`
}
