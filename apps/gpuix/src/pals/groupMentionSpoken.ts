// Spoken results for the Pal group mention picker (#37): a bare "@" stays
// silent, a typed query speaks how many Pals match (and whether Everyone is
// offered), and no matches speaks plainly, since the picker hides then. A
// trailing space means the mention is finished, so it stays silent too.
// Filtering is synchronous, so no stale count.
export function groupMentionSpoken({ query, members, everyone }: { query: string; members: number; everyone: boolean }): string {
  const trimmed = query.trim()
  if (!trimmed || /\s$/.test(query)) return ''
  if (!members && !everyone) return `No Pals match “${trimmed}”.`
  const parts = [...(members ? [`${members} ${members === 1 ? 'Pal' : 'Pals'}`] : []), ...(everyone ? ['Everyone'] : [])]
  return `${parts.join(' and ')} ${members + (everyone ? 1 : 0) === 1 ? 'matches' : 'match'} “${trimmed}”.`
}
