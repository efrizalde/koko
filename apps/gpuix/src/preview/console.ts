// Preview console (#217): the bounded buffer behind the panel. Entries arrive
// from the page bridge from load on, so opening the panel later still shows
// early errors. One buffer per preview session; a new page starts empty, so
// entries never leak across sessions or machines.
import type { PreviewConsoleLevel } from '../../../../packages/koko-client/src/previewTarget.ts'

export interface ConsoleEntry {
  level: PreviewConsoleLevel
  message: string
  /** Source location the page reported, empty when none. */
  at: string
  /** When Koko received it, epoch ms. */
  receivedAt: number
}

export type ConsoleFilter = 'all' | 'log' | 'warn' | 'error'

export const CONSOLE_MAX_ENTRIES = 300

export interface ConsoleBuffer {
  entries: ConsoleEntry[]
  /** Entries dropped because the buffer was full. */
  dropped: number
}

export const emptyConsole: ConsoleBuffer = { entries: [], dropped: 0 }

export function appendConsole(buffer: ConsoleBuffer, entry: ConsoleEntry): ConsoleBuffer {
  const entries = [...buffer.entries, entry]
  const overflow = entries.length - CONSOLE_MAX_ENTRIES
  if (overflow <= 0) return { entries, dropped: buffer.dropped }
  return { entries: entries.slice(overflow), dropped: buffer.dropped + overflow }
}

export function filterConsole(entries: readonly ConsoleEntry[], filter: ConsoleFilter): ConsoleEntry[] {
  if (filter === 'all') return [...entries]
  if (filter === 'log') return entries.filter(entry => entry.level === 'log' || entry.level === 'info' || entry.level === 'debug')
  return entries.filter(entry => entry.level === filter)
}

const pad = (value: number) => String(value).padStart(2, '0')

export function consoleTime(receivedAt: number): string {
  const date = new Date(receivedAt)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Plain text for Copy: one line per entry, level, time, message, source. */
export function consoleText(entries: readonly ConsoleEntry[], dropped = 0): string {
  const lines = entries.map(entry => `${consoleTime(entry.receivedAt)} ${entry.level} ${entry.message}${entry.at ? ` (${entry.at})` : ''}`)
  if (dropped > 0) lines.unshift(`${dropped} earlier ${dropped === 1 ? 'entry' : 'entries'} dropped`)
  return lines.join('\n')
}
