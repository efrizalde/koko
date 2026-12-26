// Spoken line for Settings, Background activity. The Right now counts
// swap their placeholders for numbers, the note under them swaps for a
// failure line, and the keep-awake description gains its hold state,
// all plain text with no live role, so opening the page announced
// nothing. There is no idle polling here, and a re-read over standing
// counts keeps the same label until a count really changes, so refresh
// and reconnection cannot chatter.
export function backgroundActivitySpoken(input: {
  counts: {
    liveSessions: number
    idleSessions: number
    terminals: number
    connections: number
  } | null
  keepAwake: 'released' | 'held' | 'unsupported' | undefined
  error: string | null
}): string {
  const error = input.error?.trim()
  const failure = error ? (/[.!?]$/.test(error) ? error : `${error}.`) : null
  if (!input.counts) return failure ?? 'Reading what is running.'
  const { liveSessions, idleSessions, terminals, connections } = input.counts
  const parts = [
    `Right now: ${liveSessions} ${liveSessions === 1 ? 'agent' : 'agents'} running, `
      + `${idleSessions} idle, kept warm, `
      + `${terminals} ${terminals === 1 ? 'shell' : 'shells'} open, `
      + `${connections} ${connections === 1 ? 'client' : 'clients'} connected.`,
  ]
  if (input.keepAwake === 'held') parts.push('Holding it awake now.')
  if (input.keepAwake === 'unsupported') parts.push('Keep awake is not available on this computer.')
  if (failure) parts.push(failure)
  return parts.join(' ')
}
