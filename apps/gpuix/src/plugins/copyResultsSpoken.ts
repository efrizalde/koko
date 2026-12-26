/** Spoken summary for the plugin copy results. Silent until results land, then counts by state so a job settling re-announces. */
export type CopyResultState = 'done' | 'waiting' | 'failed'

export function copyResultsSpoken(states: readonly CopyResultState[] | null): string {
  if (!states?.length) return ''
  const count = (state: CopyResultState) => states.filter((item) => item === state).length
  const parts = (['done', 'waiting', 'failed'] as const)
    .map((state) => [count(state), state] as const)
    .filter(([n]) => n > 0)
    .map(([n, state]) => `${n} ${state}`)
  const noun = states.length === 1 ? 'copy result' : 'copy results'
  return `${states.length} ${noun}. ${parts.join(', ')}.`
}
