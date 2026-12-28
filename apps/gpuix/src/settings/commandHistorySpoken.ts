const counts = new Intl.NumberFormat()

export type CommandHistoryState = {
  total: number | null
  cap: number | null
  loading: boolean
  failed: boolean
  clearing: boolean
}

/**
 * Spoken summary for the Terminal command history section. The count
 * line and the busy Clear button are plain text with no live role, so
 * the announcer is their single spoken source. A failed re-read keeps
 * the standing count, matching the rows still on screen; only a
 * failed first read speaks the failure, since nothing else names it.
 */
export function commandHistorySpoken({ total, cap, loading, failed, clearing }: CommandHistoryState): string {
  if (clearing) return 'Clearing command history.'
  if (total == null) return failed && !loading ? 'Koko could not read the command history.' : 'Reading command history.'
  if (loading) return 'Reading command history.'
  if (total === 0) return 'Command history ready. No recorded commands.'
  return `Command history ready. ${counts.format(total)} of ${counts.format(cap ?? 0)} recorded ${total === 1 ? 'command' : 'commands'} kept on this computer.`
}
