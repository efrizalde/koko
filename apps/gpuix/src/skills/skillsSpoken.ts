// What a screen reader hears when the Skills list changes under its search
// field and filter chips. Browsing the whole list stays silent, the rows
// themselves are the announcement. A narrowed list speaks its count, and an
// empty one speaks the visible empty line word for word.
import type { SkillFilter } from '../../../../packages/koko-client/src/skillSync.ts'

export function skillsSpoken(input: {
  query: string
  filter: SkillFilter
  count: number
  shown: number
  emptyText: string
}): string {
  const narrowed = input.query.trim() !== '' || input.filter !== 'all'
  if (!narrowed) return ''
  if (input.count === 0) return input.emptyText
  const count = input.count === 1 ? '1 skill.' : `${input.count} skills.`
  return input.shown < input.count ? `${count} Showing ${input.shown}.` : count
}
