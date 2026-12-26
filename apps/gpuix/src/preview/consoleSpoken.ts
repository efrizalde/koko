// Spoken line for the preview console level filter. Browsing All stays
// silent, a narrowed level speaks its shown entry count, and no entries at
// that level speaks the visible empty line word for word.
import type { ConsoleFilter } from './console.ts'

const NOUN: Record<Exclude<ConsoleFilter, 'all'>, [string, string]> = {
  log: ['log entry', 'log entries'],
  warn: ['warning', 'warnings'],
  error: ['error', 'errors'],
}

export function consoleSpoken(input: {
  filter: ConsoleFilter
  count: number
  dropped: number
  emptyText: string
}): string {
  if (input.filter === 'all') return ''
  if (input.count === 0) return input.emptyText
  const noun = NOUN[input.filter][input.count === 1 ? 0 : 1]
  const line = `${input.count} ${noun} shown.`
  return input.dropped > 0
    ? `${line} ${input.dropped} earlier ${input.dropped === 1 ? 'entry' : 'entries'} dropped.`
    : line
}
