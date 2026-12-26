/** Spoken summary for the skill copy results. Silent until results land, then counts by state so a queued copy settling re-announces. */
export type SkillCopyState = 'done' | 'waiting' | 'failed'

export function skillCopySpoken(states: readonly SkillCopyState[] | null): string {
  if (!states?.length) return ''
  const count = (state: SkillCopyState) => states.filter((item) => item === state).length
  const parts = (['done', 'waiting', 'failed'] as const)
    .map((state) => [count(state), state] as const)
    .filter(([n]) => n > 0)
    .map(([n, state]) => `${n} ${state}`)
  const noun = states.length === 1 ? 'copy result' : 'copy results'
  return `${states.length} ${noun}. ${parts.join(', ')}.`
}
