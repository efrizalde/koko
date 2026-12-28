const GROUP_NOUNS: Record<string, [string, string]> = {
  provider: ['agent', 'agents'],
  model: ['model', 'models'],
  project: ['project', 'projects'],
  day: ['day', 'days'],
}

/**
 * Spoken result for a narrowed Usage view. The default view (last 7 days,
 * all providers, grouped by agent) stays silent, so opening the page
 * announces nothing over the chart. A period, provider, or group change
 * speaks loading while the old frame is still on screen, then the settled
 * turn count and breakdown rows. Failure stays silent here because the
 * problem line carries the alert.
 */
export function usageSpoken(options: {
  narrowed: boolean
  loading: boolean
  hasData: boolean
  failed: boolean
  turns: number | null
  rows: number
  group: string
  periodPhrase: string
  providerName: string
  emptyText: string
}): string {
  if (!options.narrowed || options.failed) return ''
  if (options.loading) return options.hasData ? 'Loading usage.' : ''
  if (options.turns === null) return ''
  if (!options.turns && !options.rows) return options.emptyText
  const turns = `${options.turns.toLocaleString()} ${options.turns === 1 ? 'turn' : 'turns'}`
  const who = options.providerName ? ` for ${options.providerName}` : ''
  const noun = GROUP_NOUNS[options.group]
  const breakdown = options.rows && noun
    ? ` ${options.rows.toLocaleString()} ${options.rows === 1 ? noun[0] : noun[1]} shown.`
    : ''
  return `${turns}${who} ${options.periodPhrase}.${breakdown}`
}
